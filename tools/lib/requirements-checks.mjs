// 形 3 の要件の正本の組の点検（機械が確かめる物）。失敗（errors）と、止めない知らせ（notices）を分けて返す。
// 純粋な関数: ファイルを読まない・書かない。日時・乱数・localeCompare を使わず、並びは決定的。
// 表示が正本と違うこと（表示の作り直しとの比較）と、回答の画面の字数・問いの数は、ここでは見ない（表示を作る道具の側で足す）。
//
// 失敗にする code と判定:
//   duplicate-id               同じ ID の定義が 2 か所以上（モデルの duplicates）
//   undefined-reference        定義の無い ID への参照（モデルの undefinedReferences。変更/ の記録は数えない）
//   form3-grammar              形 3 の文書の形の検査（document-shape.mjs）の error。受入条件の節の外の行頭の ID など
//   undecided-without-issue    表の行のセル（出どころの列を除く）に未定・未確認・確認中・仮の答え・仮定・TBD があるのに、
//                              その行が開いている未決を指していない（未決の文書と回答の記録は見ない。回答の記録は人の答えの原文を
//                              足すだけで直せないため。答えの「未定」は反映の点検と未決で扱う）。1 件 1 文書（要求の文書）は
//                              front matter の欄を表の行のセルと同じに見る
//   ai-proposal-agreed         要求・業務の決まり・非機能の行で、出どころが AI の提案（か仮定）だけなのに状態が「合意」。
//                              出どころの括弧の外に 依頼 か問いの ID（Q-NN）が無ければ AI の提案だけと見る（空・未確定・なし・不明・調査も）。
//                              ただし画面の印で確かめた行（screenMarkState の confirmed）で、出どころの列に、数えた ○ の
//                              「画面の印 <書き出しの印 12 桁>」か、数えた「画面の答え <書き出しの印 12 桁> <問いの ID>」があれば、
//                              人が画面で確かめた行として失敗にしない
//                              （取り込みの節が書き換えられていないことは、正本の組の点検 checkAnswerImports が照らし合わせる）
// 画面の答えから書いた行: 出どころの「画面の答え <書き出しの印 12 桁> <問いの ID>」は、照合の通った取り込みの節に、その書き出しの印と
// 問いの ID の決まった答えの行があり、答えた人がその問いの答える人で、行の文（markRowText）が答えの文（選んだ候補の文か直して書いた文。
// 補足は含めない）と NFKC と空白の詰めの後で全体が一致する時だけ、その人の ○ と同じに数える（screenAnswerRows）。人の言葉の判定
// （isAiAdded）は変えない。
//   issue-without-decider      開いている未決に決める人が無い（決める人の列が無い表は答える人で見る）
//   requirement-without-function  機能の要求（種類が機能か、種類の列が無い）を指す機能が無い
//   function-without-requirement  機能が要求を指していない
//   screen-without-function    画面（と帳票・処理・連携）が機能を指していない
//   data-without-function      機能とデータの対応の表で、どの機能も「作」をしないデータ。データの一覧の置き場所が「既存（名前）」の
//                              データ（この製品で作らない、既にあるデータ）は、「作」が無くても、どれかの機能が「読」か「直」を
//                              すれば通す。「作」が無く、使う機能も無い時・名前が無い時は失敗にする（existingDataPlace）。
//                              「作」が 1 つでもあるデータは、置き場所の字によらず通す（前の版で通っていた文書を失敗に変えない）
//   requirement-without-acceptance  要求を指す受入条件が無い（除く物は下の「受入条件をまだ書けない行」）
//   rule-without-acceptance    業務の決まりを（決まり: …）で指す受入条件が無い（除き方は要求と同じ）
//   heavy-issue-not-stopping   開いている未決で、決める時が「試作を見て」「使い始める前」でなく（空・— は作る前と見る）、
//                              重さの理由が blocks-start のほかに 1 つ以上、画面からの答えが無く、承認の列が
//                              「止める（まとまり名…）」か「止める（全部）」として読めない（止めない・空・括弧の無い 止める など）。
//                              または 止める（まとまり名…）が、未決が結ぶまとまりと 1 つも重ならない（影響先を止めない）
//   answer-not-reflected       回答の記録の人の答え（答えた人が AI でない）が決まった答えなのに、結ぶ未決が開いたまま、
//                              または結ぶ例の人の答えが空のまま、または画面から取り込んだ前提の印が正本の行に反映されていない
//                              （下の「反映の点検の範囲」）
//   unknown-unit-in-approval   未決の承認の列のまとまり名が、まとまりに無い
//   unknown-answerer           未決・例・非機能の答える人（と相談先の括弧）が、目的と範囲の文書の答える人の表に無い
//   template-row-left          雛形の行の残り（ID か先頭の列が「未確定」の行。目的と範囲の文書の「背景と目的」「範囲」「利用者と関係者」の節が
//                              「未確定」のまま。1 件 1 文書の front matter の欄が「未確定」のまま。受入条件の本文が「未確定」のまま）。
//                              templateGaps の templateRows（承認の止めにも同じ物を数える）
//   non-functional-aspect-uncovered  非機能の観点（NON_FUNCTIONAL_ASPECTS）のどれかに、ID のある行で、値（測れる文）・「該当なし（理由）」・
//                              未決の ID のどれかを持つ物が無い。templateGaps の uncoveredAspects
//   heavy-aspect-provisional   重い観点（HEAVY_NON_FUNCTIONAL_ASPECTS）の行に、AI の仮の答え（出どころが AI の側で、合意でない値。
//                              「該当なし（理由）」も含む）がある。
//                              templateGaps の heavyAspectProvisional（重い観点は未決にして仮の答えを置かない）
//   requirement-unit-invalid   要求の文書の まとまり の欄が無いか、まとまりの文書の題に無い名前（モデルの warnings の
//                              id-document-owner-missing・id-document-unit-unknown）
//   requirement-function-mismatch  要求が、要求の文書の 機能 の欄と 21 の機能の行の 要求 の列（旧い組）の両方に現れ、機能の組が違う
//                              （21 の列に無い要求は比べない）
//   product-duplicate          目的と範囲の文書（part: 製品）が 2 つ以上ある（モデルの warnings の product-duplicate。読まれるのはパスの順で先の
//                              1 つだけで、後ろの文書の答える人・まとまりの順番は使われない。2 つのパスと直し方を文に出す）
// 追跡（requirement-* ・ function-* ・ screen-* ・ data-* ・ rule-*）は、段 3 は全部を見る。段 2 は、要求の 2 つと業務の決まりを
// 「重要な要求」（requirementCriticality）とそれにつながる行だけ見る。機能・画面・データの 3 つは、つながる先が無いこと自体が
// 抜けなので、段 2 でも全部を見る。
//
// 知らせ（止めない）の code:
//   unconfirmed-light-assumption  AI が足した軽い行（要求・業務の決まり・非機能は状態が合意・不採用・取り下げでない物、例は人の答えが無い物）
//   issue-after-prototype         開いている未決で、決める時が「試作を見て」
//   model-warning                 モデルの warnings（期待した表・文書が無い）
//   acceptance-pending            受入条件が無いが、下の「受入条件をまだ書けない行」として失敗にしなかった要求・業務の決まり
//   approval-unreadable           開いている未決の承認の列が読めない（重さに関係なく。承認の 1 枚はその未決が及ぶまとまりを止める）
//
// 受入条件をまだ書けない行（acceptancePending）: 状態が合意でなく、行に結ぶ（行が指すか、行を指す）開いている未決のうち、
// (1) 行のまとまりの承認を止める物（承認の列が 止める（全部）か、行のまとまりを含む 止める（…））があるか、
// (2) 未決が結ぶ別の定義が行の直接の隣（行が指す定義か、行を指す定義。目標 G・問い Q は除く）で、その隣が行のまとまりに
//     ある物（行の未決の列だけでつながる、同じまとまりでも行と関係の無い未決は数えない）がある行。
// 行のまとまりは、まとまりの文書の行ならそのまとまり、共有の正本の行は結ぶ要求をたどったまとまり（unitsOf）。
// まとまりが無い行は (1) の 止める（全部）だけで除く。(2) は承認を止めないので、知らせとまとまりの承認の 1 枚に数を出す。
//
// 反映の点検の範囲（answer-not-reflected）: 回答の記録の 1 行が「決まった答え」（空でなく、未定・分からない・未確認を含まない）で、
// 答えた人が AI でない時、(1) 行の未決の列と、ID の列が ISS の時のその未決が、決定（か取り下げ・不採用）になっていること、
// (2) 行のどこかが指す例 EX と、ID の列が EX の時のその例の、人の答えが空・「まだ聞いていない」でないこと、を確かめる。
// (3) 前提の印: 画面から取り込んだ印の行（版と書き出しの列があり、印の列が ○ × ？ の行）を、ID ごと・答えた人ごとに、その人の
// 今の文に合う最も後の印で数える（screenMarkState。取り込みの順でほかの人の印を上書きしない）。印は取り込みの節の表の文の指紋の列と
// 組にし、今の行の文（markRowText）の指紋と合う物だけを「今の文に合う」と数える（指紋の列の無い前の取り込みは文を見ない）。
// 今の文への ○ の後の書き出しで別の文に × ？ を付けた人の ○ は数えない。
// 行を確かめた（今の文に合う ○ が 1 人以上あり、止める × ？ が解けている）なら正本の行の状態が合意であること。
// 人ごとの × ？ は、解けていなければ（下）反映が要る: × は状態が不採用か取り下げか、その ID に結ぶ開いた未決でその書き出しの印
// （画面の印 <12 桁>）を行のどこかに持つ物があるか、行の文を直し（指紋のある印は今の文に合わない）、出どころにその書き出しの印を書き、
// 状態が合意でないこと。？ はその ID に結ぶ開いた未決で、その書き出しの印を持つ物があること（「結ぶ」は、未決の行がその ID を
// 指すか、その行の列が未決を指すか。取り込みの前から結んでいた未決は、印を足すまで数えない）。× ？ が解けたとは、その書き出しの印を
// 持つ結ぶ未決が閉じ、その未決に答える人の照合の通った画面の決まった答えがある時。文を直した行は前の印が数えられないので、重い行は
// 次の回の画面の ○ まで承認を止める。答えの中身と正本の文の一致は確かめない（出どころの「画面の答え <印> <問いの ID>」の全体の一致を除く）。
//
// 画面からの取り込みの節の照合（checkAnswerImports。正本の組の点検 checkRequirementSet が、取り込みの記録を読んで呼ぶ）:
//   answer-import-changed      取り込みの記録にある節の sha256 が、今の節と違う（取り込みの記録が読めない時も）
//   answer-import-unrecorded   取り込みの記録に無い取り込みの節がある。版の列のある回答の記録の行が、取り込みの節の外にある
//   answer-import-missing      取り込みの記録にある節が、回答の記録に無い
//   heavy-mark-not-from-screen AI が足した重い行（要求・業務の決まり・非機能）が合意なのに、照合の通った取り込みの節に、その行の
//                              印 ○ が無い（重い前提の印は、画面の取り込みでなければ答えに数えない）
//   heavy-answer-not-from-screen 作る前に決める重い未決（issueWeight が重く、決める時が作る前）が閉じている（決定・不採用・取り下げ・
//                              対象外など。取り下げも、重い問いを承認の関門から外すので人の答えと同じに扱う）のに、照合の通った
//                              取り込みの節に、ID の列か未決の列がその未決で、決まった答え（未定・分からない・未確認を含まない）の行が無い
//                              （重い例の人の答えの出どころは、まだ点検しない）
// 印の行の文の指紋は取り込みの節の中（表の列）にあるので、節の sha256 の照合が指紋も守る（指紋だけを消す・書き換えると
// answer-import-changed）。取り込みの記録だけを書き換えても指紋は変わらない。
// 守り方の限界: 編集は止めず、点検で見つける。回答の記録の節と取り込みの記録（節の sha256）を両方とも書き換えると、照らし合わせても
// 見つからない（指紋の列を消して前の取り込みに見せかけることも含む。取り込みの記録は同じ正本の組の中のファイルで、署名は無い）。
// git の履歴とレビューで見る。
import { createHash } from 'node:crypto';
import { documentFormat } from './document-format.mjs';
import { FORMAT3_DIRECTORY, markdownLines, productDocumentShape } from './document-shape.mjs';
import { compareCodePoints, compareIds, documentLabel, parseRelationCell, parseRespondent } from './requirements-model.mjs';
import { PRODUCT_DOCUMENT_NAME } from './product-documents.mjs';
import { intakeTitleAspect, isBriefAmendTitle } from './requirements-weight.mjs';
// 観点の問いの表は、呼ばれた時にだけ読む（互いに読み込み合うので、読み込みの時には使わない）。
import { INTAKE_ASPECT_QUESTIONS } from './intake-issues.mjs';
import { BRIEF_CHOICE_SOURCE_MARK, HEAVY_NON_FUNCTIONAL_ASPECTS, NEW_ANSWERER_MARK, NON_FUNCTIONAL_ASPECTS, isAiAdded, isFunctionalRequirement, isOpenIssue, isRequestRaisedIssue, isToolRaisedHeavyIssue, issueLinks, issueUnits, issueWeight, requirementKind, rowWeight, unitsOf } from './requirements-weight.mjs';
import { SCREEN_TRANSITIONS_STEP } from './requirements-next-steps.mjs';
import { ASK_PREFIX, NO_TEXT_ANSWER, UNDECIDED_ANSWER_TERMS, UNKNOWN_ANSWER, askAnswer } from './requirements-answer-words.mjs';

export const CHECK_ERROR_CODES = Object.freeze([
  'duplicate-id', 'undefined-reference', 'form3-grammar', 'undecided-without-issue', 'ai-proposal-agreed', 'issue-without-decider',
  'requirement-without-function', 'function-without-requirement', 'screen-without-function', 'data-without-function',
  'requirement-without-acceptance', 'rule-without-acceptance', 'heavy-issue-not-stopping', 'answer-not-reflected',
  'unknown-unit-in-approval', 'unknown-answerer', 'template-row-left', 'non-functional-aspect-uncovered', 'heavy-aspect-provisional',
  'requirement-unit-invalid', 'requirement-function-mismatch', 'product-duplicate',
]);
// 要求の文書の属する先の誤り（モデルの warnings の code）。点検は失敗（requirement-unit-invalid）にする。
const PRODUCT_DUPLICATE_CODE = 'product-duplicate';
const UNIT_WARNINGS = Object.freeze(['id-document-owner-missing', 'id-document-unit-unknown']);
export const CHECK_NOTICE_CODES = Object.freeze(['unconfirmed-light-assumption', 'issue-after-prototype', 'model-warning', 'acceptance-pending', 'approval-unreadable']);
export const REQUIREMENT_TIERS = Object.freeze([2, 3]);
// 決まっていないことを表す語（表の行のセルで探す）。「未確定」は雛形の空欄の印なので入れない。
export const UNDECIDED_WORDS = /未定|未確認|確認中|仮の答え|仮定|(?<![A-Za-z])TBD(?![A-Za-z])/i;
// 回答の記録の答えが「決まっていない」ことを表す語（選んだ答えの側の部分一致）。文言の定数は requirements-answer-words.mjs
// （取り込み・intake と共有する。決まっていない答えの文言）。
export { NO_TEXT_ANSWER, ASK_PREFIX, UNKNOWN_ANSWER, UNDECIDED_ANSWER_TERMS, askAnswer };
const UNDECIDED_ANSWER_WORDS = new RegExp(UNDECIDED_ANSWER_TERMS.join('|'));
// 取り込み（requirements-import.mjs の answerOf）は答えを「選んだ答え。補足: 補足の文」と書く。決まったかは選んだ答えの側だけで見る
// （候補を選び、補足に「分からない」と書いた答えは決まった答え。「ほかの人に聞く」は選んだ答えの側が「分からない（…）」）。
const ANSWER_NOTE = '。補足: ';
// 選んだ答えの側が空（「。補足: …」で始まる）なら決まっていない。
const chosenPart = text => String(text ?? '').split(ANSWER_NOTE)[0];
// 「どれでもない（書いた文は無い）」は、選んだ答えの側の全体が NO_TEXT_ANSWER の時だけ決まっていない
// （人が直して書いた自由文に同じ語があっても未定にしない）。
const UNDECIDED_ANSWER = { test: text => UNDECIDED_ANSWER_WORDS.test(chosenPart(text)) || chosenPart(text).trim() === NO_TEXT_ANSWER
  || (String(text ?? '').includes(ANSWER_NOTE) && chosenPart(text).trim() === '') };
const EMPTY = /^(?:|—|-|–|―|未確定|なし|無し)$/;
const SOURCE_COLUMN = '出どころ';
const SCREEN_ANSWER_COLUMN = '版';
const CLOSED_ROW = /^(?:不採用|取り下げ)/;
const AGREED = '合意';
const SENSITIVE_REQUIREMENT_KIND = /権限|セキュリティ|個人情報|記録|移行/;
const DATA_WRITE = /^(?:作|直|消)$/;
// データの一覧の「置き場所」の列で、この製品で作らない（既にある）データを表す書き方。「既存（名前）」（括弧は全角・半角）。
// 「既存」だけ・括弧の中が空は、名前の書き忘れ。ほかの字（空・未確定・「既存のテーブル …」などの文）は既存と見ない。
export const EXISTING_DATA_PLACE_COLUMN = '置き場所';
export const EXISTING_DATA_PLACE_EXAMPLE = '既存（sales.daily_sales）';
// 名前の所に書いても名前にならない仮置きの語（全体がこの語だけの時。名前の一部に含むだけなら名前として読む）と、記号だけの字。
const EXISTING_DATA_PLACEHOLDER_NAMES = new Set(['未確定', '未定', '未確認', '確認中', '設計で決める', '後で決める', 'あとで決める', '不明', 'なし', '無し', '無', 'tbd', '名前']);
const SYMBOLS_ONLY = /^[\p{P}\p{S}\s]+$/u;
const isPlaceholderName = name => EXISTING_DATA_PLACEHOLDER_NAMES.has(name.toLowerCase()) || SYMBOLS_ONLY.test(name);
/**
 * 置き場所の字が、既にあるデータの書き方か。欄の全体が「既存」か「既存（…）」の時だけ既存と見る（後ろに字が続く物は見ない）。
 * 正規表現を使わずに切り出す（空白の長い欄でも、字数に比例する時間で終わる）。
 * @param {unknown} place 置き場所の列の字（列が無ければ undefined）
 * @returns {{ existing: boolean, name: string|null }} existing が真で name が null なら、名前の書き忘れ（括弧が無い・中が空・仮置きの語だけ）
 */
export function existingDataPlace(place) {
  const none = { existing: false, name: null };
  // NFKC の後で見るので、全角の括弧も半角になっている。
  const text = String(place ?? '').normalize('NFKC').trim();
  if (!text.startsWith('既存')) return none;
  const rest = text.slice('既存'.length).trimStart();
  if (rest === '') return { existing: true, name: null };
  if (rest.length < 2 || !rest.startsWith('(') || !rest.endsWith(')')) return none;
  const name = rest.slice(1, -1).trim();
  return { existing: true, name: name && !isPlaceholderName(name) ? name : null };
}
const SCREEN_KINDS = Object.freeze(['UI', 'RP', 'BT', 'IF']);
// 受入条件をまだ書けない行の (2) で、行の直接の隣に数えない種類。
const NOT_NEIGHBOR_KINDS = Object.freeze(['G', 'Q', 'ISS']);

// 画面からの取り込み（取り込みの CLI が回答の記録に足す節と、その記録）。
export const ANSWER_IMPORT_ERROR_CODES = Object.freeze(['answer-import-changed', 'answer-import-unrecorded', 'answer-import-missing', 'heavy-mark-not-from-screen', 'heavy-answer-not-from-screen']);
// 取りこぼしの点検の code: 照合の通った取り込みの節（今の取り込みが足した節）の、人が書いた 1 文に、入れた行も入れない理由も結んでいない。
export const WORDS_LINK_ERROR_CODE = 'human-words-unlinked';
// 道具が展開した組で、答える人の表に、依頼した人の知らない名前があるのに、その人に聞いてよいかを依頼した人に聞く未決の行が無い（か、形が違う・画面の答え無しで閉じた）。
export const NEW_ANSWERER_ERROR_CODE = 'new-answerer-unasked';
// 道具が展開した組で、人が画面で答えた後に、その未決の題が書き換わっている（答えは、答えた時に本人が見た問いの文に結ぶ）。
export const ANSWER_TITLE_ERROR_CODE = 'answer-title-changed';
/** 取り込みの照合の失敗のほかに、承認も止める点検の失敗（聞いてよいかを確かめていない答える人・題が書き換わった答え）。 */
// 道具が展開した組の印が、2 つの置き場（依頼の記録と、取り込みの記録の expandedBy）の片方にしか無い。
export const PROVENANCE_MARK_ERROR_CODE = 'heavy-provenance-mismatch';
export const APPROVAL_STOPPING_CHECK_CODES = Object.freeze([PROVENANCE_MARK_ERROR_CODE, NEW_ANSWERER_ERROR_CODE, ANSWER_TITLE_ERROR_CODE, 'answer-not-reflected', 'ai-proposal-agreed']);
/** 承認も止める点検の失敗のうち、AI の側が直す物の、直し方（断りの文の終わりに足す）。 */
export const APPROVAL_STOP_FIXES = Object.freeze({
  'answer-not-reflected': '（AI が、`requirements reflect --tier 2|3` の案内のとおりに、人の答えを正本へ写す。人の操作は要りません）',
  'ai-proposal-agreed': '（AI が直す: 回答の画面の ○ がある行は、出どころに「画面の印 <書き出しの印>」を足す。○ の無い行は、状態を合意待ちに戻す。人の操作は要りません）',
});
/** 承認も止める点検の失敗の 1 件を、理由の 1 行にする（承認の判定と承認の 1 枚が同じ文を出す）。 */
export const approvalStopLine = error => `承認の前に直す事: ${String(error.detail).replace(/\s*\n\s*/g, ' ')}${APPROVAL_STOP_FIXES[error.code] ?? ''}`;
// 画面の決まった答えがあるのに、重い観点の行の値が空のまま（点検では知らせ。これからの承認は止める）。
export const ANSWERED_VALUE_NOTICE_CODE = 'answered-value-missing';
// ？ で名指しされた人の印を待っている行（承認の止め waitingMarks が止める）。
export const MARK_WAIT_NOTICE_CODE = 'named-mark-waiting';
// 承認を止める、取り込みの照合の失敗（回答の記録の取り込みの節が書き換えられた・記録に無い・消えた）。
// 承認のコマンド（requirements-approval.mjs）と承認の 1 枚（requirements-views.mjs）が同じ物を数える。
export const IMPORT_INTEGRITY_CODES = Object.freeze(['answer-import-changed', 'answer-import-unrecorded', 'answer-import-missing']);
export const ANSWER_IMPORT_HEADING = '画面からの取り込み';
export const ANSWER_IMPORT_RECORD_NAME = '取り込みの記録.json';
export const ANSWER_IMPORT_RECORD_SCHEMA_VERSION = 1;
const EXPORT_COLUMN = '書き出し';
const MARK_COLUMN = '印';
/** 取り込みの節の表で、印を付けた行の文の指紋（markRowFingerprint）を書く列（節の sha256 が指紋も守る）。 */
export const MARK_PRINT_COLUMN = '文の指紋';
const MARKS = Object.freeze(['○', '×', '？']);
// 出どころの列に書く、画面の印への参照（「画面の印 0123456789ab」）。
const SCREEN_MARK_REFERENCE = /画面の印\s*[:：]?\s*([0-9a-f]{12})(?![0-9a-f])/g;

const kindOf = id => id.slice(0, id.indexOf('-'));
const textOf = value => (value === undefined || value === null || String(value).trim() === '' ? null : String(value).trim());
const blank = value => { const text = textOf(value); return text === null || EMPTY.test(text); };
const adopted = definition => !CLOSED_ROW.test(definition.status ?? '');

/** 出どころの文にある、画面の印への参照（書き出しの印 12 桁）。 */
export const screenMarkReferences = source => [...String(source ?? '').matchAll(SCREEN_MARK_REFERENCE)].map(match => match[1]);
// 出どころに書く、画面の答えから書いた行の印（「画面の答え 0123456789ab ISS-03」。書き出しの印 12 桁と問いの ID）。
const SCREEN_ANSWER_REFERENCE = /画面の答え\s*[:：]?\s*([0-9a-f]{12})(?![0-9a-f])\s*[、,]?\s*((?:ISS|EX)-\d+)(?!\d)/g;
/** 出どころの文にある、画面の答えへの参照（書き出しの印 12 桁と問いの ID）。括弧の中でも外でも読む。 */
export const screenAnswerReferences = source => [...String(source ?? '').matchAll(SCREEN_ANSWER_REFERENCE)].map(match => ({ exportSha: match[1], questionId: match[2] }));
/** 回答の記録の行が、画面から取り込んだ前提の印の行か（版と書き出しの列が空でなく、印が ○ × ？）。 */
const isImportedMarkRow = answer => !blank(answer.columns[SCREEN_ANSWER_COLUMN]) && !blank(answer.columns[EXPORT_COLUMN]) && MARKS.includes(textOf(answer.columns[MARK_COLUMN]));

/**
 * 印を付ける行の文（回答用紙が印の行に出す文のうち、出どころを除いた部分: 名前と、非機能は値）。回答用紙（requirements-views.mjs）は
 * この文に「 — 出どころ: …」を足して出す。行の文の指紋（markRowFingerprint）と、画面の答えとの全体の一致はこの文で見る。
 * 出どころと状態は入れない（印の反映で出どころに画面の印を足し、状態を合意にしても、文は変わらない）。
 */
export const markRowText = definition => {
  // 後で決める重い未決の印の行: 決める時と題を合わせた文。決める時か題が変われば、前の印は数えない。
  if (definition.kind === 'ISS') return deferralRowText({ id: definition.id, when: definition.columns?.['決める時'], title: definition.name });
  const value = definition.kind === 'NF' && !blank(definition.columns?.['値']) ? `: ${definition.columns['値']}` : '';
  return `${definition.name}${value}`;
};
/** 後で決める重い未決の印の行の文（「〈ID〉は〈決める時〉に決めてよい: 〈題〉」）。回答用紙と指紋が同じ文を使う。 */
export const deferralRowText = issue => `${issue.id}は「${String(issue.when ?? '').trim() || '—'}」に決めてよい: ${String(issue.title ?? '').trim()}`;
/** 印を付ける行の文の指紋（markRowText の sha256。取り込みが取り込みの節の表の文の指紋の列に書く）。 */
export const markRowFingerprint = definition => createHash('sha256').update(markRowText(definition), 'utf8').digest('hex');
// 画面の答えと行の文を比べる形（Unicode の正規化 NFKC と、空白の詰め）。
const comparable = text => String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const ANSWER_LABEL_COLUMN = '正本の記号';
const RECOMMENDATION_WORDS = 'AI のおすすめでよい';
// 取り込みの答え（答え（原文））のうち、人が選んだか書いた文（選んだ候補の「記号: 候補の文」の候補の文か、「直して書く」で書いた文）。
// 補足（。補足: より後）は含めない。おすすめでよい（AI の言葉）は null。
function screenAnswerText(answer) {
  const chosen = chosenPart(answer.answer).trim();
  if (chosen === '' || chosen.includes(RECOMMENDATION_WORDS)) return null;
  const label = textOf(answer.columns[ANSWER_LABEL_COLUMN]);
  if (label === null || blank(label)) return chosen;
  const prefix = `${label}: `;
  return chosen.startsWith(prefix) ? chosen.slice(prefix.length) : null;
}
// ---- 人の答えを、答えた時に本人が見た問いの文に結ぶ（印のある組だけ。結び方はこの 1 か所） ----
/** 取り込みが、答えの無い問いの「質問」の列の終わりに付ける印。 */
export const UNCONFIRMED_QUESTION_SUFFIX = '（確かめていない）';
// 題を比べる形（表のセルの決まりで変わる字だけをそろえる: 縦棒の逃がし・改行・空白。NFKC）。
const titleKey = text => comparable(String(text ?? '').replaceAll('\\|', '|'));
/** 取り込みの節の「質問」の列にある、答えた時の題（答えの無い印は外す）。 */
export function answeredTitle(answer) {
  const text = String(answer?.question ?? '').trim();
  return text.endsWith(UNCONFIRMED_QUESTION_SUFFIX) ? text.slice(0, -UNCONFIRMED_QUESTION_SUFFIX.length).trim() : text;
}
/** 答えた時の題が、その未決の今の題の全文と同じか（どの組でも同じ比べ方。未決が無ければ偽）。 */
export function answeredSameTitle(model, answer) {
  const issue = model.issues.find(row => row.id === answer?.id);
  return Boolean(issue) && titleKey(answeredTitle(answer)) === titleKey(issue.title);
}
/**
 * 答えの行が、今の題のその未決への答えか。印（道具が展開した組）の無い組と、未決でない問い（例）への答えは、今までどおり ID だけで結ぶ
 * （更新しただけで、承認済みの案件が新しく失敗しないように）。印のある組では、答えた時の題が正本の題の全文と同じ時だけ合う。
 */
export function answerBoundToIssue(model, answer) {
  if (!hasHeavyProvenance(model) || !model.issues.some(row => row.id === answer?.id)) return true;
  return answeredSameTitle(model, answer);
}
// 答えが、その観点の問い（題の頭に観点の名前がある問い）に、今の題のまま付いた物か（どの組でも同じ決まり）。
const answersAspect = (model, answer, definition) => {
  const aspect = intakeTitleAspect(answeredTitle(answer));
  return aspect !== null && aspect === String(definition.columns?.['観点'] ?? '').trim() && answeredSameTitle(model, answer);
};
// 同じ観点の行が 2 つ以上ある時に、1 つの答え・1 つの文で数える行は 1 つだけ（ID の若い行）。matches は、その行が同じ答え・文を写しているか。
const firstAspectRow = (model, definition, matches) => {
  const aspect = String(definition.columns?.['観点'] ?? '').trim();
  const rows = Object.values(model.definitions).filter(row => row.kind === 'NF' && String(row.columns?.['観点'] ?? '').trim() === aspect && matches(row)).sort((a, b) => compareIds(a.id, b.id));
  return rows[0]?.id === definition.id;
};
// ---- 答え直し: 同じ問い（同じ ID・同じ題）への、同じ人の答えは、最も後の物だけが答え ----
// どちらが後かは、回答の記録の中の並び（取り込みの順。後回しの答えと同じ取り方）。後の書き出しでその問いが未回答（答えの行が空）の時は、前の答えが残る。
// 印（道具が展開した組）の無い組では、前から通っていた点検を新しく失敗にしないように、点検では今までどおり数え、承認の止めを数える間だけ
// この決まりで数える（strictLatestModels）。
const strictLatestModels = new WeakSet();
const latestOnly = model => hasHeavyProvenance(model) || strictLatestModels.has(model);
/**
 * もう閉じた問いへの答え直し（取り込みが「食い違い」として、ID の無い行に残した物）。問いの答えの行ではないが、本人が後から違う事を言った印。
 * その人の前の答えは終わり、決まった答えには数えない（supersededAnswers が、決まっていない後の答えとして読む）。
 * @returns {{ id: string, answer: string, answeredBy: string|null, document: string, line: number, columns: object, conflict: string }[]}
 */
export const closedReanswers = (model, verified = []) => screenHumanNotes(model, verified, { every: true }).filter(note => note.conflict)
  .map(note => ({ id: note.conflict, answer: UNKNOWN_ANSWER, answeredBy: note.person, document: note.document, line: note.line, columns: { [EXPORT_COLUMN]: note.exportSha }, conflict: note.text }));
/**
 * 後の答えに置き換わった答えの行 → その問いへの、その人の最も後の答えの行（照合の通った節の、印でない、空でない答え）。
 * 後の答えが、決まった答え・「分からない」・後回しの答え・「ほかの人に聞く」・「（文が無い）」のどれでも、前の答えは終わる。
 * もう閉じた問いへの答え直し（closedReanswers）も、後の答えに数える（どの題への答えも終わる）。
 * @returns {Map<object, object>}
 */
export function supersededAnswers(model, verified = []) {
  const groups = new Map();
  for (const answer of model.answers.filter(row => row.id && insideSections(row, verified) && !isImportedMarkRow(row) && !blank(row.answer)).sort(placeOrder)) {
    const key = `${answer.id}\u0000${textOf(answer.answeredBy) ?? ''}\u0000${titleKey(answeredTitle(answer))}`;
    groups.set(key, [...(groups.get(key) ?? []), answer]);
  }
  for (const again of closedReanswers(model, verified)) for (const [key, list] of groups) if (key.startsWith(`${again.id}\u0000${again.answeredBy ?? ''}\u0000`)) groups.set(key, [...list, again].sort(placeOrder));
  const superseded = new Map();
  for (const list of groups.values()) for (const answer of list.slice(0, -1)) if (!answer.conflict) superseded.set(answer, list[list.length - 1]);
  return superseded;
}
const NO_SUPERSEDED = new Map();
const supersededIn = (model, verified) => (latestOnly(model) ? supersededAnswers(model, verified) : NO_SUPERSEDED);
/**
 * 答え直す前の答えのままの行（後の答えも決まった答えで、文が違う時）: 前の答えの書き出しの印を出どころに持つ行と、
 * 状態に前の答えの文だけがある閉じた未決。印の有無に関係なく数える（点検の失敗にするのは印のある組だけ。承認の止めは、どの組でも）。
 * @returns {{ id: string, document: string, line: number, question: string, column: string, text: string, source: string, detail: string }[]}
 */
export function staleAnswerRows(model, verified = []) {
  const rows = [];
  const decidedText = answer => (UNDECIDED_ANSWER.test(answer.answer) || NOT_ASKED.test(answer.answer) ? null : (screenAnswerText(answer) ?? chosenPart(answer.answer)).trim());
  for (const [before, after] of supersededAnswers(model, verified)) {
    const [old, now] = [decidedText(before), decidedText(after)];
    const [oldSha, nowSha] = [textOf(before.columns[EXPORT_COLUMN]), textOf(after.columns[EXPORT_COLUMN])];
    if (old === null || now === null || old === now || kindOf(before.id) !== 'ISS' || !oldSha || !nowSha) continue;
    const person = textOf(after.answeredBy) ?? '答えた人';
    const said = `${person}が ${before.id} に答え直した（前の答え「${old}」→ 後の答え「${now}」）のに、`;
    const fix = `AI が、後の答えを 1 字も変えずに写し、出どころを「画面の答え ${nowSha} ${before.id}」にする。人の操作は要りません`;
    for (const definition of Object.values(model.definitions)) {
      if (!['REQ', 'BR', 'NF'].includes(definition.kind) || !adopted(definition)) continue;
      if (!screenAnswerReferences(definition.source).some(entry => entry.exportSha === oldSha && entry.questionId === before.id)) continue;
      rows.push({ id: definition.id, document: definition.document, line: definition.line, question: before.id, column: definition.kind === 'NF' ? '値' : '行の文', text: now, source: `画面の答え ${nowSha} ${before.id}`,
        detail: `${said}行 ${definition.id} の出どころが、前の答えの書き出し（画面の答え ${oldSha} ${before.id}）のまま（${fix}）` });
    }
    const issue = model.issues.find(row => row.id === before.id);
    if (issue && !isOpenIssue(issue) && String(issue.status ?? '').includes(old) && !String(issue.status ?? '').includes(now)) {
      rows.push({ id: issue.id, document: issue.document, line: issue.line, question: before.id, column: '状態', text: `決定（${now}）`, source: `画面の答え ${nowSha} ${before.id}`,
        detail: `${said}未決 ${issue.id} の状態が、前の答えのまま（状態: ${issue.status}）（AI が、状態を「決定（${now}）」にする。人の操作は要りません）` });
    }
  }
  return rows.sort((a, b) => compareIds(a.id, b.id) || compareCodePoints(a.detail, b.detail));
}

/**
 * 人が画面で答えた後に、題が書き換わっている未決（印のある組だけ。未決ごとに、最も新しい画面の答えが、決まった答えか
 * 「決まらないまま作り始めてよい」で、答えた時の題が今の題と違う物）。
 * @returns {{ id: string, person: string|null, asked: string, document: string, line: number }[]}
 */
export function retitledAnswers(model, verified = []) {
  if (!hasHeavyProvenance(model)) return [];
  const latest = new Map();
  for (const answer of model.answers) {
    if (!insideSections(answer, verified) || isImportedMarkRow(answer) || blank(answer.answer) || !model.issues.some(issue => issue.id === answer.id)) continue;
    const before = latest.get(answer.id);
    if (!before || placeOrder(before, answer) < 0) latest.set(answer.id, answer);
  }
  return [...latest.values()].filter(answer => !answerBoundToIssue(model, answer) && (!UNDECIDED_ANSWER.test(answer.answer) || parseDeferAnswer(answer.answer)?.ok === true))
    .map(answer => ({ id: answer.id, person: textOf(answer.answeredBy), asked: answeredTitle(answer), document: answer.document, line: answer.line }))
    .sort((a, b) => compareIds(a.id, b.id));
}
// 問い（未決・例）の答える人。
const questionAnswerer = (model, questionId) => (model.issues.find(issue => issue.id === questionId) ?? model.examples.find(example => example.id === questionId))?.answerer?.name ?? null;

/**
 * 行の出どころの「画面の答え <書き出しの印> <問いの ID>」ごとに、照合の通った取り込みの節の、その書き出しの印と問いの ID の
 * 決まった答えの行を探し、人の ○ と同じに数えるかを返す（画面の答えから書いた行）。数えるのは、答えた人がその問いの答える人で、
 * 行の文（markRowText）が答えの文と NFKC と空白の詰めの後で全体が一致する時だけ。非機能の行は、値の列だけが答えの文と全体で一致する時も
 * 数える（答えの文をそのまま値に入れた行。決めること・観点の名前は比べない。その問いがこの行に結ぶ時だけ）。by は一致した物（row: 行の文、value: 値、無ければ null）。
 * @returns {{ exportSha: string, questionId: string, answer: object, person: string|null, answererMatches: boolean, textMatches: boolean, by: 'row'|'value'|null, counts: boolean }[]}
 */
export function screenAnswerRows(model, definition, verified = []) {
  const references = screenAnswerReferences(definition?.source);
  if (!references.length) return [];
  const answers = screenDecidedAnswers(model, verified).filter(answer => !NOT_ASKED.test(answer.answer));
  const found = [];
  const rowText = comparable(markRowText(definition));
  const valueText = definition.kind === 'NF' && !blank(definition.columns?.['値']) ? comparable(definition.columns['値']) : null;
  for (const reference of references) {
    const answerer = questionAnswerer(model, reference.questionId);
    for (const answer of answers) {
      if (answer.id !== reference.questionId || textOf(answer.columns[EXPORT_COLUMN]) !== reference.exportSha) continue;
      const person = textOf(answer.answeredBy);
      const answerText = screenAnswerText(answer);
      const answererMatches = person !== null && answerer !== null && person === answerer;
      const written = answerText === null ? null : comparable(answerText);
      // 値だけの一致は、その問い（未決）がこの行に結ぶ時だけ数える（行の未決の列がその問いを指すか、問いの行がこの行を指す）。
      // 「決まりは無い」のような、どの観点にも当てはまる答えの文を、別の観点の行の値に写しても数えない。
      // 出どころにその問いの ID を書いただけでは結んだと数えない（この道の印そのものが出どころに問いの ID を書くため）。
      const tied = kindOf(reference.questionId) === 'ISS' && ((model.definitions[reference.questionId]?.references ?? []).some(entry => entry.id === definition.id)
        || (model.incoming[reference.questionId] ?? []).some(entry => entry.id === definition.id && entry.column === '未決'));
      // 値だけの一致で数えるのは、答えた時の題が今の題の全文と同じで、その題の頭の観点がこの行の観点と同じ時だけ（どの組でも同じ）。
      // 1 つの答えで数える行は 1 つだけ（同じ観点の行が 2 つあっても、ID の若い行だけ）。
      const sameAnswer = row => comparable(row.columns?.['値']) === written && screenAnswerReferences(row.source).some(entry => entry.exportSha === reference.exportSha && entry.questionId === reference.questionId);
      const valueBound = () => answersAspect(model, answer, definition) && firstAspectRow(model, definition, sameAnswer);
      const by = written === null || written === '' ? null : written === rowText ? 'row' : written === valueText && tied && valueBound() ? 'value' : null;
      const textMatches = by !== null;
      found.push({ ...reference, answer, person, answererMatches, textMatches, by, counts: answererMatches && textMatches });
    }
  }
  return found;
}

// ---- 人が画面に書いた文をそのまま使った行 ----
// 出どころに書く、人が画面に書いた文から作った行の印（「画面の言葉 0123456789ab ほかに気づいたこと」。書き出しの印 12 桁と、書いた場所）。
// 場所は 5 つ: 問いの補足（「ISS-03 の補足」「EX-02 の補足」）・絵の補足・たどって気づいたこと・ほかに気づいたこと。
export const SCREEN_WORDS_PLACES = Object.freeze({ figure: '絵の補足', walk: 'たどって気づいたこと', other: 'ほかに気づいたこと' });
const SCREEN_WORDS_REFERENCE = /画面の言葉\s*[:：]?\s*([0-9a-f]{12})(?![0-9a-f])\s*[、,]?\s*((?:ISS|EX)-\d+ の補足|(?:ISS|EX)-\d+ の答え|絵の補足|たどって気づいたこと|ほかに気づいたこと)/g;
/** 出どころの文にある、画面の言葉への参照（書き出しの印 12 桁と、書いた場所）。 */
export const screenWordsReferences = source => [...String(source ?? '').matchAll(SCREEN_WORDS_REFERENCE)].map(match => ({ exportSha: match[1], place: match[2] }));
// 決まっていない事を言う文（決まりに数えない）。
const UNDECIDED_SENTENCE = /(?:分|わ)から(?:ない|ず|ん)|(?:分|わ)かりません|聞いて(?:ください|下さい|ほしい|欲しい|みて)|決まって(?:い)?(?:ない|ません)|決めて(?:い)?(?:ない|ません)|未定|未確認|確認中|[？?]\s*$/;
const withoutPeriod = text => String(text ?? '').trim().replace(/[。．]+$/, '').trim();
// 箇条の頭の番号（① ② ③ …）だけを外す（人が書いた文と行の文を比べる時だけ。「3 か月分」のような、文の中身の数字は外さない）。
const withoutListMark = text => String(text ?? '').replace(/^\s*[\u2460-\u2473]\s*/, '');
/**
 * 人が書いた文を 1 文ずつに分ける（句点・感嘆符・疑問符の後ろと改行で区切る。文末の句点は入れない。空の文は除く）。
 * 取り込みの節の表の改行（<br>）は改行として読む。
 * @returns {string[]}
 */
export function humanSentences(text) {
  // 文の頭の「？1」「?2」（絵の中の印の番号）では切らない（文の終わりの「？」では今までどおり切る）。
  return String(text ?? '').replace(/<br\s*\/?>/g, '\n').replace(HEAD_MARK_NUMBER, '$1\u0001')
    .split(/(?<=[。．！？!?])|\r?\n/).map(part => withoutPeriod(part.replaceAll('\u0001', '？'))).filter(Boolean);
}
const HEAD_MARK_NUMBER = /(^|[\n。．！!])\s*[？?](?=\s*[0-9０-９])/g;
// 前の切り方（頭の「？1」でも切る）。前の切り方で書いた行き先の表・行の文を、今までどおり数えるためだけに使う。
const earlierSentences = text => String(text ?? '').replace(/<br\s*\/?>/g, '\n').split(/(?<=[。．！？!?])|\r?\n/).map(withoutPeriod).filter(Boolean);
// 印 ？ の横の文のうち、印と「聞く相手」で道具がもう扱っている物。文の全体が、分からないと言うだけの形（「よく分かりません」「いつ入るかは、
// 私には分かりません」）か、答える人の表の人に聞くよう言うだけの形（「情報システムの田中さんに聞いてください」）の時だけ。前にほかの事を言う文
// （「取り消せないはずですが分かりません」「…したいので部長に聞いてください」）と、表に無い人の名前は、言った中身なので落とさない。
const UNSURE_WORDS = /^(?:(?:それ|これ|ここ|この(?:行|所))は、?)?(?:(?:私|自分)(?:に|で)は、?)?(?:よく|まだ|全く)?(?:(?:分か|わか|知)りません|決めていません)$/;
const UNSURE_QUESTION = /^(.*?か(?:どうか)?)(?:は|も)?、?((?:(?:私|自分)(?:に|で)は、?)?(?:よく|まだ|全く)?(?:(?:分か|わか|知)りません|決めていません))$/;
const SAYS_MORE = /(?:です|ます|でした|ました|だ|い|た)が|けど|けれど|ものの|ので|から|はず|たい|ほしい|欲しい|べき/;
const ASK_SOMEONE = /^(?:(?:それ|これ|ここ|この(?:行|所)|詳しく)は、?)?(.+?)(?:さん|様)?に(?:も)?(?:聞いて|確かめて|確認して|相談して|尋ねて)(?:ください|下さい)$/;
const bareName = name => String(name).replace(/(?:さん|様)$/, '');
const unsureOnly = (text, names) => {
  if (UNSURE_WORDS.test(text)) return true;
  const question = UNSURE_QUESTION.exec(text), asked = ASK_SOMEONE.exec(text)?.[1];
  // 「か」の前に読点のある文は、前で中身を言っている（「締めは 25 日で、延ばすかは分かりません」）。
  if (question) return !SAYS_MORE.test(question[1]) && !/[、,]/.test(question[1]);
  // 名前の前は「情報システムの」のような所属だけ（助詞や読点のある文は、ほかの事を言っている）。
  return Boolean(asked) && names.some(name => asked === bareName(name) || asked.endsWith(`の${bareName(name)}`) && !/[0-9０-９、,はがをにでもと]/.test(asked.slice(0, -bareName(name).length - 1)));
};
// 「無し」だけの文（書く事が無いと言っているだけの文。行き先を求めない）。
const NOTHING_SENTENCE = /^(?:特に)?(?:無し|なし|ありません)(?:です)?$/;
// 印の行の答え「× 違う: 補足」の補足（取り込みが書く形）。
const MARK_NOTE = /^[○×？]\s*(?:そのとおり|違う|分からない)\s*[:：]\s*([\s\S]+)$/;
const MARK_NOTE_PLACE = 'の印の補足';
/**
 * 照合の通った取り込みの節にある、人が画面に書いた文（問いの補足・絵の補足・たどって気づいたこと・ほかに気づいたこと）。
 * 選んだ候補の文・直して書いた答え（問いの答えそのもの。screenAnswerRows が見る）と、印の行の補足（○ × ？ の横の文）は入れない。
 * ID の無い行（絵・気づいたこと）は回答の記録の行の一覧に入らないので、表から読む。
 * every を真にすると、直して書いた答えの本文（「<問いの ID> の答え」）と、取り込みが残した、照らし合わせで外した答え（「外した答え <ID>」）・
 * 食い違い（「食い違い <ID>」）と、印の行の補足（「<行の ID> の印の補足」。mark に印）も入れる（取りこぼしの点検が使う。whole が真の物は、文に分けずに
 * 1 件として扱う）。印の行の補足は、行き先を求めるだけで、行の文にしてもその人の ○ とは数えない。
 * @returns {{ exportSha: string, person: string|null, place: string, text: string, document: string, line: number, whole?: boolean }[]}
 */
export function screenHumanNotes(model, verified = [], { every = false } = {}) {
  const notes = [];
  for (const table of model.tables ?? []) {
    const at = name => table.header.indexOf(name);
    const answerAt = table.header.findIndex(name => name.startsWith('答え') && name !== '答えた人');
    if (answerAt < 0 || at(EXPORT_COLUMN) < 0 || at('ID') < 0) continue;
    for (const row of table.rows) {
      if (!insideSections({ document: table.document, line: row.line }, verified)) continue;
      const cellAt = index => (index < 0 ? '' : String(row.cells[index] ?? '').trim());
      const exportSha = cellAt(at(EXPORT_COLUMN)), answer = cellAt(answerAt), id = cellAt(at('ID')), question = cellAt(0);
      if (blank(answer) || blank(exportSha)) continue;
      const person = textOf(cellAt(at('答えた人'))), mark = cellAt(at(MARK_COLUMN));
      if (MARKS.includes(mark)) {
        const note = every && !blank(id) ? MARK_NOTE.exec(answer)?.[1].trim() ?? '' : '';
        if (note !== '') notes.push({ exportSha, person, place: `${id} ${MARK_NOTE_PLACE}`, mark, text: note.replace(/<br\s*\/?>/g, '\n').trim(), document: table.document, line: row.line });
        continue;
      }
      let place = null, text = answer;
      const push = (where, words, whole = false) => notes.push({ exportSha, person, place: where, text: words.replace(/<br\s*\/?>/g, '\n').trim(), document: table.document, line: row.line, ...(whole ? { whole: true } : {}) });
      if (every && /^(?:ISS|EX)-\d+$/.test(id) && blank(cellAt(at(ANSWER_LABEL_COLUMN)))) {
        // 直して書いた答えの本文（候補の記号の無い答え。「分からない」「ほかの人に聞く」・書いた文の無い答え・おすすめでよい は人の文でない）。
        const chosen = chosenPart(answer).trim();
        if (chosen !== '' && !chosen.startsWith(UNKNOWN_ANSWER) && chosen !== NO_TEXT_ANSWER && !chosen.includes(RECOMMENDATION_WORDS)) push(`${id} の答え`, chosen);
      }
      if (every && blank(id)) {
        const outside = /^食い違い（.*?([A-Z]+-\d+)）$/.exec(question) ?? null;
        const rejected = outside ? null : /^照らし合わせで外した答え（([^。）]+)。/.exec(question);
        if (outside) { push(`食い違い ${outside[1]}`, answer, true); notes.at(-1).conflict = outside[1]; continue; }
        if (rejected) { push(`外した答え ${rejected[1]}`, answer, true); continue; }
      }
      if (/^(?:ISS|EX)-\d+$/.test(id)) {
        const cut = answer.indexOf(ANSWER_NOTE);
        if (cut < 0) continue;
        place = `${id} の補足`;
        text = answer.slice(cut + ANSWER_NOTE.length);
      } else if (!blank(id)) continue;
      else if (/^絵/.test(question)) place = SCREEN_WORDS_PLACES.figure;
      else if (question === '画面をたどって気づいたこと') place = SCREEN_WORDS_PLACES.walk;
      else if (question.includes('ほかに気づいたこと')) place = SCREEN_WORDS_PLACES.other;
      if (place === null) continue;
      notes.push({ exportSha, person: textOf(cellAt(at('答えた人'))), place, text: text.replace(/<br\s*\/?>/g, '\n').trim(), document: table.document, line: row.line });
    }
  }
  return notes;
}
// 言い切っていない言い方。
const HEDGED_SENTENCE = /たぶん|多分|おそらく|恐らく|かもしれ|かも(?:です)?$|[（(]仮[）)]|仮に|仮で|仮の|とりあえず|取り敢えず|暫定|一旦|いったん|迷って|はず|と思(?:う|います|われ)|気が(?:し|す)|だろう|でしょう|らしい(?:です)?$|よう(?:だ|です)$|みたい(?:だ|です)?$|(?:確か|たしか)(?![めにな])|予定(?:だ|です)?$|検討中|かな$|(?:ん|の)じゃない(?:か|です)|のではない(?:か|です)/;
/**
 * 行の出どころの「画面の言葉 <書き出しの印> <場所>」ごとに、照合の通った取り込みの節の、その書き出しのその場所に人が書いた文を探し、
 * その人の ○ と同じに数えるかを返す。数えるのは次の全部が合う時だけ:
 * - 行の文（業務の決まり・要求は行の文、非機能は値）が、書いた文の 1 文（humanSentences の 1 つ）と NFKC と空白の詰めの後で全体が一致する
 *   （1 文の一部・2 文をつないだ文・1 字違いは数えない。文末の句点は比べない）
 * - 書いた人が、その行に印を付けられる人（rowAudience）
 * - その 1 文が、決まっていない事を言う文（分からない・聞いてください・決まっていない など）でない
 * 読みやすくした文は「説明」の列に置く（比べない）。full は書いた全文（行の文の横に開いて見せる）。
 * saidByOther は、上のうち「書いた人が、その行に印を付けられる人」だけが合わない物（重い観点の非機能は入れない）。それだけでは数えない。
 * handsBack は、そのうち言い切っている文（担当の人が書いた本人を名指しした時に、その人の ○ と数える物）。
 * @returns {{ exportSha: string, place: string, person: string|null, sentence: string|null, full: string, textMatches: boolean, audienceMatches: boolean, undecided: boolean, counts: boolean, saidByOther: boolean, handsBack: boolean, document: string, line: number }[]}
 */
export function screenSentenceRows(model, definition, verified = []) {
  const references = screenWordsReferences(definition?.source);
  if (!references.length || !['REQ', 'BR', 'NF'].includes(definition.kind)) return [];
  const own = definition.kind === 'NF' ? (blank(definition.columns?.['値']) ? null : definition.columns['値']) : definition.name;
  const rowText = own === null ? null : comparable(withoutListMark(withoutPeriod(own)));
  const audience = rowAudience(model, definition);
  // 直して書いた答えの本文（「<問いの ID> の答え」）も、補足と同じに 1 文ずつ見る（照らし合わせで外した答え・食い違いは入れない）。
  const notes = screenHumanNotes(model, verified, { every: true }).filter(note => !note.whole);
  const gone = supersededIn(model, verified);
  const replaced = supersededAnswers(model, verified);
  const wordsOf = row => (row.kind === 'NF' ? (blank(row.columns?.['値']) ? null : row.columns['値']) : row.name);
  const found = [];
  for (const reference of references) {
    for (const note of notes) {
      if (note.exportSha !== reference.exportSha || note.place !== reference.place) continue;
      const sentence = rowText === null || rowText === '' ? null : [...humanSentences(note.text), ...earlierSentences(note.text)].find(entry => comparable(withoutListMark(entry)) === rowText) ?? null;
      const textMatches = sentence !== null;
      const audienceMatches = note.person !== null && audience.includes(note.person);
      const undecided = textMatches && UNDECIDED_SENTENCE.test(sentence);
      // 重い観点の行は、その観点の問い（題の頭に観点の名前がある問い）の補足に書いた文の時だけ数える。1 つの文で数える行は 1 つだけ。
      const heavyRow = definition.kind === 'NF' && HEAVY_NON_FUNCTIONAL_ASPECTS.includes(String(definition.columns?.['観点'] ?? '').trim());
      const questionId = /^((?:ISS|EX)-\d+) の補足$/.exec(reference.place)?.[1] ?? null;
      const sameWords = row => !blank(row.columns?.['値']) && comparable(withoutPeriod(row.columns['値'])) === rowText && screenWordsReferences(row.source).some(entry => entry.exportSha === reference.exportSha && entry.place === reference.place);
      const aspectMatches = !heavyRow || (questionId !== null && firstAspectRow(model, definition, sameWords)
        && model.answers.some(answer => answer.id === questionId && textOf(answer.columns[EXPORT_COLUMN]) === reference.exportSha && insideSections(answer, verified) && !isImportedMarkRow(answer) && !gone.has(answer) && answersAspect(model, answer, definition)));
      // 答えの本文の文: 重い観点の行には使わない（その観点の問いの答えは「画面の答え」の道）。その答えが、同じ人の最も後の答えで、
      // 答えた時の題が今の題と同じ時だけ。1 つの文で数える行は 1 つだけ（同じ文・同じ印の行が 2 つあれば、ID の若い行）。
      const answerId = /^((?:ISS|EX)-\d+) の答え$/.exec(reference.place)?.[1] ?? null;
      const answerRow = answerId === null ? null : model.answers.find(answer => answer.id === answerId && answer.document === note.document && answer.line === note.line) ?? null;
      const firstRow = () => Object.values(model.definitions).filter(row => ['REQ', 'BR', 'NF'].includes(row.kind) && wordsOf(row) !== null && comparable(withoutListMark(withoutPeriod(wordsOf(row)))) === rowText
        && screenWordsReferences(row.source).some(entry => entry.exportSha === reference.exportSha && entry.place === reference.place)).sort((a, b) => compareIds(a.id, b.id))[0]?.id === definition.id;
      // 同じ答えのほかの文（「ただし…」「…は誤りです」など）も、全部そのまま行になっている時だけ（前後の文を落とすと、意味が変わるため）。
      const usedAsRow = words => Object.values(model.definitions).some(row => ['REQ', 'BR', 'NF'].includes(row.kind) && adopted(row) && wordsOf(row) !== null && comparable(withoutListMark(withoutPeriod(wordsOf(row)))) === words
        && screenWordsReferences(row.source).some(entry => entry.exportSha === reference.exportSha && entry.place === reference.place));
      // 決まっていない事を言う文は、行き先の表で、その文がそのまま入った開いた未決（か、その問い自身がまだ開いている時の、その問い）に結んであればよい
      // （関係の無い未決に結んで、落とした条件を隠さない）。
      const holdsWords = (issue, words) => issue.id === answerId || Object.values(issue.columns ?? {}).some(cell => comparable(cell).includes(words));
      const placedOnIssue = words => wordLinksOf(model).some(link => link.exportSha === reference.exportSha && link.place === reference.place && comparable(withoutListMark(link.text)) === words
        && link.rows.length > 0 && link.rows.every(id => model.issues.some(issue => issue.id === id && isOpenIssue(issue) && holdsWords(issue, words))));
      const wholeUsed = () => humanSentences(note.text).map(entry => comparable(withoutListMark(entry))).every(words => words === rowText || NOTHING_SENTENCE.test(words) || usedAsRow(words) || (UNDECIDED_SENTENCE.test(words) && placedOnIssue(words)));
      const answerMatches = answerId === null || (!heavyRow && answerRow !== null && !replaced.has(answerRow) && answerBoundToIssue(model, answerRow) && firstRow() && wholeUsed());
      const holds = textMatches && !undecided && aspectMatches && answerMatches;
      // 書いた人が、この行に印を付けられる人でない時（重い観点の非機能は除く）: 印を付けられる人が ？ でこの人を名指しした時だけ、この人の ○ と数える（screenMarkState）。
      const saidByOther = holds && !audienceMatches && !heavyRow && (model.answerers ?? []).some(answerer => answerer.name === note.person);
      // 言い切っていない文（たぶん・かもしれない・仮）は、任せられても数えない（書いた本人の画面に出して、印をもらう）。
      const handsBack = saidByOther && !HEDGED_SENTENCE.test(sentence);
      found.push({ ...reference, person: note.person, sentence, full: note.text, textMatches, audienceMatches, undecided, aspectMatches, answerMatches, counts: holds && audienceMatches, saidByOther, handsBack, document: note.document, line: note.line });
    }
  }
  return found;
}

// ---- 取りこぼしの点検（人が書いた文の行き先） ----
/** 行き先の表の列（回答の記録に AI が書く表。1 文ごとに、入れた行の ID か、入れない理由を書く）。 */
export const WORDS_LINK_COLUMNS = Object.freeze(['書き出し', '書いた所', '文', '入れた行', '入れない理由']);
/**
 * 人が書いた文（直して書いた答えの本文・補足・絵の補足・気づいたこと・照らし合わせで外した答え・食い違い）のうち、行き先の表に、
 * 同じ書き出しの印・同じ場所・全体が同じ文（NFKC と空白の詰め。文末の句点は比べない）の行が無いか、その行の「入れた行」に正本にある ID が
 * 無く「入れない理由」も空の物。見るのは、取り込みの記録で行き先を求める印（linkRequired。今の取り込みが書く）の付いた、照合の通った節だけ
 * （前の版で取り込んだ節には求めない）。
 * @returns {{ exportSha: string, place: string, sentence: string, person: string|null, document: string, line: number }[]}
 */
export function unlinkedHumanWords(model, verified = []) {
  return humanWordStates(model, verified).filter(entry => !entry.auto && entry.row !== 'linked').map(({ auto, row, ...entry }) => entry);
}
/**
 * 人が書いた文のうち、AI が「入れない理由」だけを書いて、どの行にも入れなかった物（承認の 1 枚に、理由と並べて全部出す）。
 * @returns {{ exportSha: string, place: string, sentence: string, person: string|null, reason: string }[]}
 */
export function leftOutWords(model, verified = []) {
  return humanWordStates(model, verified).filter(entry => !entry.auto && entry.row === 'linked' && entry.reason).map(({ exportSha, place, sentence, person, reason }) => ({ exportSha, place, sentence, person, reason }));
}
/**
 * 人が書いた文のうち、AI が「入れた行」の ID を書いて結んだが、その行のどれにも、その文がそのまま入っていない物（言い換えた物・関係の無い行に
 * 結んだ物。道具は意味を比べられないので、承認の 1 枚に、書いた文と入れた行の文を並べて出す）。
 * @returns {{ exportSha: string, place: string, sentence: string, person: string|null, rows: { id: string, text: string }[] }[]}
 */
export function rewordedWords(model, verified = []) {
  // データ・画面などの行は、名前だけでは見比べられないので、中身の列も添える（ID・状態・出どころ・結びの列は除く）。
  const rest = row => Object.entries(row.columns ?? {}).filter(([name, value]) => !blank(value) && value !== row.name && !/ID$|^(?:状態|出どころ|未決|機能|要求|担当)$/.test(name)).map(([, value]) => value).join('・');
  const textOfRow = id => { const row = model.definitions[id]; if (row.kind === 'BR' && !adopted(row)) return `（採らない）${row.name}`; if (row.kind === 'NF' && !blank(row.columns?.['値'])) return row.columns['値'];
    return ['REQ', 'BR', 'NF', 'ISS', 'EX', 'AC', 'G'].includes(row.kind) || !rest(row) ? row.name : `${row.name}: ${rest(row)}`; };
  // 出どころの列に写しただけの文は、行の中身に入った物と数えない。
  const holds = (id, words) => comparable(model.definitions[id].name).includes(words) || Object.entries(model.definitions[id].columns ?? {}).some(([name, cell]) => name !== '出どころ' && comparable(cell).includes(words));
  return humanWordStates(model, verified).filter(entry => !entry.auto && !entry.reopen && entry.row === 'linked' && entry.placed?.length && !entry.placed.some(id => holds(id, comparable(entry.sentence))))
    .map(({ exportSha, place, sentence, person, placed }) => ({ exportSha, place, sentence, person, rows: placed.map(id => ({ id, text: textOfRow(id) })) }));
}
/** 行き先の表の見出し（回答の記録。取り込みが、書き出し・書いた所・文まで書いて出す）。 */
export const WORDS_LINK_HEADING = '人が書いた文の行き先';
/** 今の取り込みが、節の頭の文に足す 1 文（節の sha256 が守る）。この文のある節は、取り込みの記録の欄に頼らず、人が書いた文の行き先を求める。 */
export const WORDS_LINK_NOTE = '人が書いた文は、「人が書いた文の行き先」の表で、入れた行か入れない理由に結びます。';
/**
 * 行き先の表にまだ行の無い、人が書いた文（道具が結んだと数える文は除く）。取り込みが、この一覧を表に足す（同じ文を二重に足さない）。
 * @returns {{ exportSha: string, place: string, sentence: string }[]}
 */
export function missingWordLinkRows(model, verified = []) {
  return humanWordStates(model, verified).filter(entry => !entry.auto && entry.row === 'none').map(({ exportSha, place, sentence }) => ({ exportSha, place, sentence }));
}
// 行き先の表の行（書き出し・書いた所・文ごと。rows は「入れた行」の ID、linked は結んであるか、reason は理由だけで結んだ時の理由）。
function wordLinksOf(model) {
  const links = [];
  for (const table of model.tables ?? []) {
    if (!WORDS_LINK_COLUMNS.every(name => table.header.includes(name))) continue;
    const cellOf = (row, name) => String(row.cells[table.header.indexOf(name)] ?? '').trim();
    for (const row of table.rows) {
      const rows = parseRelationCell(cellOf(row, '入れた行')).map(reference => reference.id);
      const placed = rows.length > 0 && rows.every(id => Object.hasOwn(model.definitions, id)), reason = cellOf(row, '入れない理由');
      const linked = placed || hasReason(reason);
      links.push({ exportSha: cellOf(row, '書き出し'), place: cellOf(row, '書いた所'), text: comparable(withoutPeriod(cellOf(row, '文').replaceAll('\\|', '|'))), rows, placed, linked, reason: linked && !placed ? reason : null });
    }
  }
  return links;
}
// 人が書いた 1 文ごとの様子。auto: 道具が結んだと数える（「画面の言葉 …」でその文をそのまま行にした・直して書いた答えの文が、閉じたその未決の行に
// そのまま入っている・「画面の答え …」でその答えの文をそのまま行にした）。row: 行き先の表の行（linked: 結んである、present: 行はあるが空、none: 無い）。
function humanWordStates(model, verified) {
  const required = verified.filter(section => section.linkRequired === true);
  if (!required.length) return [];
  const key = (exportSha, place, text) => `${exportSha}\u0000${place}\u0000${text}`;
  const own = new Set();
  for (const definition of Object.values(model.definitions)) {
    for (const found of screenSentenceRows(model, definition, required)) if (found.textMatches) own.add(key(found.exportSha, found.place, comparable(found.sentence)));
    for (const found of screenAnswerRows(model, definition, required)) if (found.textMatches) own.add(key(found.exportSha, `${found.questionId} の答え`, comparable(withoutPeriod(chosenPart(found.answer.answer)))));
  }
  const decidedIn = (place, text) => {
    const id = / の答え$/.test(place) ? place.replace(/ の答え$/, '') : null;
    const issue = id === null ? null : model.issues.find(row => row.id === id);
    return !!issue && !isOpenIssue(issue) && Object.values(issue.columns ?? {}).some(cell => comparable(cell).includes(text));
  };
  // もう閉じた問いへの、本人（今の答える人か、前に答えた人）の答え直しか。settled: 問いを開き直したか、その後に同じ人か今の答える人がもう一度答えた。
  // 本人でない人の答えは null（ほかの文と同じに、入れた行か入れない理由に結ぶ。理由は承認の 1 枚に出る）。
  const reopenOf = note => {
    if (!note.conflict) return null;
    const issue = model.issues.find(row => row.id === note.conflict), example = issue ? null : model.examples.find(row => row.id === note.conflict);
    const current = (issue ?? example)?.answerer?.name ?? null;
    const given = model.answers.filter(answer => answer.id === note.conflict && insideSections(answer, verified) && !isImportedMarkRow(answer) && !blank(answer.answer));
    if (note.person !== current && !given.some(answer => textOf(answer.answeredBy) === note.person)) return null;
    const again = given.some(answer => placeOrder(note, answer) < 0 && [note.person, current].includes(textOf(answer.answeredBy)));
    return { id: note.conflict, settled: again || (issue ? isOpenIssue(issue) : Boolean(example) && !example.answer.answered) };
  };
  const answererNames = model.answerers.map(answerer => answerer.name);
  const links = wordLinksOf(model);
  // 本人が後から答え直して終わった、前の答えの本文は、行き先を求めない（今の答えは、後の答えだけ）。
  const gone = supersededAnswers(model, verified);
  const ended = note => / の答え$/.test(note.place) && !note.conflict && [...gone.keys()].some(answer => answer.document === note.document && answer.line === note.line);
  const states = [];
  for (const note of screenHumanNotes(model, required, { every: true })) {
    for (const sentence of note.whole ? [withoutPeriod(note.text)].filter(Boolean) : humanSentences(note.text)) {
      const text = comparable(sentence);
      const rowsOf = part => links.filter(link => link.exportSha === note.exportSha && link.place === note.place && link.text === part);
      const rows = rowsOf(text);
      // 前の切り方（頭の「？1」で切った形）で書いた行き先の表: 切った物の全部に行き先（か、道具が結んだ行）があれば、結んだと数える。
      const parts = rows.length || note.whole ? [] : earlierSentences(sentence).map(comparable);
      const earlier = parts.length > 1 && parts.every(part => own.has(key(note.exportSha, note.place, part)) || rowsOf(part).some(link => link.linked));
      const reopen = reopenOf(note);
      if (reopen !== null) {
        // 本人の答え直しは、理由では結べない。問いを開き直したか、その後にもう一度答えた時に、結んだと数える。
        states.push({ exportSha: note.exportSha, place: note.place, sentence, person: note.person, document: note.document, line: note.line, reopen: reopen.id, auto: false, row: reopen.settled ? 'linked' : rows.length ? 'present' : 'none' });
        continue;
      }
      // 前の切り方で書いた行き先は、切った物の行を合わせて見る。
      const used = rows.length ? rows : earlier ? parts.flatMap(rowsOf) : [];
      const placed = [...new Set(used.filter(link => link.placed).flatMap(link => link.rows))];
      const reasons = rows.length && placed.length ? [] : used.map(link => link.reason).filter(Boolean);
      states.push({ exportSha: note.exportSha, place: note.place, sentence, person: note.person, document: note.document, line: note.line, ...(note.mark ? { mark: note.mark } : {}), ...(reasons.length ? { reason: reasons[0] } : {}), ...(placed.length ? { placed } : {}),
        auto: ended(note) || !note.whole && (own.has(key(note.exportSha, note.place, text)) || decidedIn(note.place, text) || NOTHING_SENTENCE.test(text) || note.mark === '？' && unsureOnly(text, answererNames)), row: earlier || rows.some(link => link.linked) ? 'linked' : rows.length ? 'present' : 'none' });
    }
  }
  return states;
}
// 入れない理由として数える文か。空・「—」と、1 語だけの物（不要・なし・対象外 など。区切りも空白も無い、6 字までの文）は理由に数えない。
const hasReason = value => {
  const text = String(value ?? '').normalize('NFKC').trim().replace(/[。.．]+$/, '');
  return !blank(text) && (text.length > 6 || /[\s、,（(・:：]/.test(text));
};
const unlinkedDetail = entry => (entry.reopen ? `${entry.person ?? '答えた人'} が、もう閉じた問い ${entry.reopen} に、後から違う答え「${entry.sentence}」を返した（入れない理由では片付けられない。${reopenTodo(entry.reopen)}）` : unplacedDetail(entry));
const reopenTodo = id => (kindOf(id) === 'EX' ? `${id} の「人の答え」を空に戻し、もう一度答えてもらう` : `${id} の状態を「未決」に戻し、もう一度答えてもらう`);
const unplacedDetail = entry => `${entry.person ?? '答えた人'} が書き出し ${entry.exportSha} の「${entry.place}」に書いた文「${entry.sentence}」に、行き先が無い（回答の記録の行き先の表に、その文の行の「入れた行」に ID か、「入れない理由」に理由を書く。「不要」「なし」のような 1 語だけの理由は数えない）`;

// ---- 反映の案内（取り込みの出力の reflect） ----
// 正本の組の点検（checkRequirements）が見つけた、答えの反映の漏れ（answer-not-reflected）の 1 件ずつの案内。点検を先に呼んでいなければ空。
const unreflectedByModel = new WeakMap();
const SCREEN_WORDS_PLACE = /^(?:(?:ISS|EX)-\d+ の補足|絵の補足|たどって気づいたこと|ほかに気づいたこと)$/;
/**
 * 照合の通った取り込みの節の答えのうち、AI が正本へ写す物の案内（答え 1 件ごとの、入れる所と書き方）。照らす側と同じ関数から作るので、
 * 案内のとおりに写せば照合が通り、写した後は同じ案内を出さない。道具がもう結んだ物・写す物の無い答え（候補を選んだだけ・○ だけ）は出さない。
 * - heavy-answer: 重い観点の問いの決まった答え → その問いを「未決」の列で指す（か、問いの行が指す）非機能の行の「値」（screenAnswerRows が数える形）。
 * - defer: 「決まらないまま作り始めてよい」→ 未決の行の 決める時・決める人・仮の答えの先頭（deferralState が照らす 3 列のうち、まだ違う物）。
 * - mark-words: ○ × ？ の横に書いた 1 文 → 行き先の表のその文の行（question はその行の ID）。
 * - words: 人が書いた 1 文（補足・絵の補足・気づいたこと）→ そのまま行の文にする（screenSentenceRows が数える形）。行き先のまだ無い文だけ。
 * @returns {{ kind: string, question: string|null, file: string|null, row: string|null, table: string|null, column: string, text: string, source: string|null, todo: string }[]}
 */
export function reflectGuide(model, verified = []) {
  const items = [];
  // 同じ問いに答え直した時は、最も後の答えだけを案内する（前の答えと後の答えを交互に「写せ」と言い続けない）。
  const decided = screenDecidedAnswers(model, verified), last = new Map();
  for (const answer of decided) { const before = last.get(answer.id); if (!before || placeOrder(before, answer) < 0) last.set(answer.id, answer); }
  for (const answer of decided) {
    if (last.get(answer.id) !== answer) continue;
    if (NOT_ASKED.test(answer.answer) || kindOf(answer.id) !== 'ISS') continue;
    const text = screenAnswerText(answer), exportSha = textOf(answer.columns[EXPORT_COLUMN]);
    if (text === null || blank(text) || exportSha === null) continue;
    const tied = definition => (model.definitions[answer.id]?.references ?? []).some(entry => entry.id === definition.id)
      || (model.incoming[answer.id] ?? []).some(entry => entry.id === definition.id && entry.column === '未決');
    for (const definition of Object.values(model.definitions)) {
      if (definition.kind !== 'NF' || !adopted(definition) || !HEAVY_NON_FUNCTIONAL_ASPECTS.includes(textOf(definition.columns?.['観点']) ?? '') || !tied(definition)) continue;
      // 値に写して ○ と数えるのは、その観点の問い（題の頭に観点の名前がある問い）への答えだけ。数えない形には案内を出さない。
      if (!answersAspect(model, answer, definition)) continue;
      if (screenAnswerRows(model, definition, verified).some(found => found.textMatches && found.questionId === answer.id && found.exportSha === exportSha)) continue;
      items.push({ kind: 'heavy-answer', question: answer.id, file: definition.document, row: definition.id, table: null, column: '値', text: text.trim(), source: `画面の答え ${exportSha} ${answer.id}`,
        todo: `${definition.id} の「値」に、この文を 1 字も変えずに入れ、出どころにこの印を書く。未決の ID は列に残す。答えた人がこの問いの答える人の時だけ、その人の ○ と数える` });
    }
  }
  for (const [id, deferral] of screenDeferrals(model, verified)) {
    const issue = model.issues.find(row => row.id === id);
    if (!issue || deferral.ok !== true || !isOpenIssue(issue) || deferralState(issue, deferral).counts) continue;
    const column = Object.keys(issue.columns ?? {}).find(name => name.startsWith('仮の答え')) ?? '仮の答え（おすすめ）と理由';
    const base = { kind: 'defer', question: id, file: issue.document, row: id, table: null, source: null };
    if (String(issue.when ?? '').trim() !== deferral.when) items.push({ ...base, column: '決める時', text: deferral.when, todo: `${id} の「決める時」を、この語にする（承認の列は「止めない」）` });
    if (String(issue.decider ?? '').trim() !== deferral.who) items.push({ ...base, column: '決める人', text: deferral.who, todo: `${id} の「決める人」を、この名前にする` });
    if (!recommendationCell(issue).startsWith(deferral.until)) items.push({ ...base, column, text: deferral.until, todo: `${id} の「${column}」の先頭に、この文を 1 字も変えずに書く（後ろに理由を足してよい）` });
  }
  // 答えの反映の漏れ（重い観点でない問いの決まった答え・例の答え・○ × ？ の印）。点検と同じ所から作る。
  const lastText = id => { const answer = last.get(id); return answer ? screenAnswerText(answer) : null; };
  const pending = (unreflectedByModel.get(model) ?? []).filter(item => item.kind !== 'answer' || lastText(item.question) === null || String(item.text).includes(lastText(item.question).trim()));
  // 同じ答えを 2 回取り込んだ時は、同じ行の同じ文の案内を 1 件にする（後の取り込みの物を残す）。
  const placeOf = item => `${item.row} ${item.column} ${item.text}`, lastAt = new Map(pending.map((item, index) => [placeOf(item), index]));
  items.push(...pending.filter((item, index) => item.kind !== 'answer' || lastAt.get(placeOf(item)) === index));
  // 「ほかの人に聞く」: 問いの答える人を、書かれた人に変える（表に無い人は、答える人の表にも足す）。点検の知らせ（ask-answerer-mismatch）と同じ所から作る。
  const names = new Set(model.answerers.map(entry => entry.name));
  const newRows = new Map();
  const issueDocument = (model.tables ?? []).find(table => table.header.includes(ISSUE_ID_COLUMN))?.document ?? model.issues[0]?.document ?? null;
  for (const notice of convergenceNotices(model, verified)) {
    if (notice.code !== 'ask-answerer-mismatch') continue;
    const who = notice.who;
    items.push({ kind: 'ask', question: notice.id, file: notice.document, row: notice.id, table: null, column: '答える人', text: who, source: null,
      todo: `${notice.id} の答える人を、この名前に変える（括弧に元の答える人を書く）${names.has(who) ? '' : '。答える人の表に無い名前なので、答える人の表にも 1 行足す'}` });
    // 印のある組: 依頼した人の知らない名前（ほかの人が書いた、表に無い名前）には、その人に聞いてよいかの未決の行も足す。
    const asked = parseRespondent(who).name ?? who;
    if (hasHeavyProvenance(model) && !names.has(asked) && !knownAnswerers(model, verified).has(asked) && !model.issues.some(issue => newAnswererAsked(issue) === asked) && !newRows.has(asked)) {
      newRows.set(asked, newAnswererRow(model, asked, newAnswererOrigin(model, verified, asked), newRows.size));
      items.push({ kind: 'ask', question: notice.id, file: issueDocument, row: null, table: '未決の一覧', column: null, text: newRows.get(asked), source: null,
        todo: `「${asked}」は、${requesterOf(model)?.name ?? REQUESTER_NAME}の知らない名前なので、答える人の表に足す時は、この 1 行を未決の一覧にそのまま足す（聞いてよいかを${requesterOf(model)?.name ?? REQUESTER_NAME}に聞く。答えが付くまで承認を止める）` });
    }
  }
  // 新しく聞く人の問いに、依頼した人が「別の人に聞く」と答えた時: その人を答える人にしている開いた未決を、依頼した人に戻す。
  if (hasHeavyProvenance(model)) {
    for (const row of model.issues) {
      const refused = newAnswererAsked(row);
      const redirect = refused ? answererRedirect(model, verified, row, refused) : null;
      // 補足が空の答えは、答えた事に数えない（元の問いを動かさない）。
      if (!redirect || redirect.problem === 'empty') continue;
      const back = requesterOf(model)?.name ?? REQUESTER_NAME;
      if (redirect.problem) {
        // 2 人以上の名前: 結ばずに、その問いを開いたままにして、もう一度聞く。
        items.push({ kind: 'ask', question: row.id, file: row.document, row: row.id, table: null, column: '状態', text: '未決', source: null,
          todo: `${row.id} で${back}が「${redirect.note}」と書いたが、名前が 2 人以上に読める。元の問いの答える人は変えず、${row.id} を未決のままにして、回答の画面でもう一度答えてもらう（1 人だけ書いてください）` });
        continue;
      }
      const to = redirect.name;
      // 足す人: 答える人の表にまだ居ない時だけ（依頼した人の名前を書いた時は、元の問いが依頼した人に戻る）。
      const addPerson = to === back || model.answerers.some(answerer => answerer.name === to) ? null : to;
      for (const issue of model.issues) {
        if (issue.id === row.id || !isOpenIssue(issue) || issue.answerer?.name !== refused) continue;
        items.push({ kind: 'ask', question: issue.id, file: issue.document, row: issue.id, table: null, column: '答える人', text: to, source: null, removePerson: refused, addPerson, answerer: to,
          todo: `${row.id} で${back}が「別の人に聞く」を選び、「${to}」と書いたので、${issue.id} の答える人を${to}にする（答える人の表から「${refused}」の行を外す${addPerson ? `。「${to}」の行を足す。${back}が自分で書いた名前なので、聞いてよいかの問いは要らない` : ''}）` });
      }
    }
  }
  for (const entry of humanWordStates(model, verified)) {
    if (entry.auto || entry.row === 'linked') continue;
    if (entry.reopen) {
      const at = model.issues.find(row => row.id === entry.reopen) ?? model.examples.find(row => row.id === entry.reopen) ?? null;
      items.push({ kind: 'reopen', question: entry.reopen, file: at?.document ?? null, row: entry.reopen, table: null, column: kindOf(entry.reopen) === 'EX' ? '人の答え' : '状態', text: kindOf(entry.reopen) === 'EX' ? '—' : '未決', source: null,
        todo: `${entry.person ?? '答えた人'} が、閉じた後に違う答え「${entry.sentence}」を返した。${reopenTodo(entry.reopen)}（前の答えで決めた行は、答えが付くまで決まりに数えない）` });
      continue;
    }
    if (entry.mark) {
      const id = entry.place.slice(0, -MARK_NOTE_PLACE.length).trim();
      items.push({ kind: 'mark-words', question: id, file: null, row: null, table: WORDS_LINK_HEADING, column: null, text: entry.sentence, source: null,
        todo: `${entry.person ?? '答えた人'} が ${id} の ${entry.mark} の横に書いた文。${entry.mark === '×' ? '行を直すか、採らない事にする' : `この文がよいと言った中身が今の ${id} の文にあれば、ほかの人の答えに書き換える時も落とさない（残す所が無い時は、別の行にする）`}。行き先の表のこの文の行に、入れた行の ID（${id} でよい）か、入れない理由を書く` });
      continue;
    }
    if (!SCREEN_WORDS_PLACE.test(entry.place)) continue;
    items.push({ kind: 'words', question: /^(?:ISS|EX)-\d+/.exec(entry.place)?.[0] ?? null, file: null, row: null, table: '業務の決まり・非機能・要求の表（決まりにする時）', column: '行の文（非機能は値）', text: entry.sentence,
      source: `画面の言葉 ${entry.exportSha} ${entry.place}`,
      todo: '決まりにする時は、この 1 文を 1 字も変えずに行の文にし、出どころにこの印を書く（読みやすくした文は「説明」へ。書いた人がその行の答える人の時だけ、その人の ○ と数えるので、行は、書いた人が主に読むまとまりの文書に置く）。決まっていない事を言う文は、その文を「決まらないと困ること」に 1 字も変えずに書いた未決にする。入れない時は、行き先の表のこの文の行に理由を書く' });
  }
  // 出どころに貼る文は、入れる行の表に「出どころ」の列がある時だけ出す（未決の一覧には無い。その時は、todo と text だけで足りる）。
  const hasSourceColumn = item => (model.tables ?? []).some(table => table.document === item.file && table.header.includes(SOURCE_COLUMN) && table.rows.some(row => row.cells.some(cell => String(cell).trim() === item.row)));
  return items.map(item => (item.row !== null && item.source !== null && !hasSourceColumn(item) ? { ...item, source: null } : item));
}

// ---- 行を出す相手（回答用紙・点検・人の言葉の数え方が同じ決まりを使う） ----
/** 依頼した人の呼び名（依頼の展開が答える人の表に書く名前）。 */
export const REQUESTER_NAME = '依頼した人';
/** 依頼した人（答える人の表の「依頼した人」。その名前の人が居なければ表の最初の人。表が空なら null）。 */
export function requesterOf(model) {
  const list = model.answerers ?? [];
  return list.find(answerer => answerer.name === REQUESTER_NAME) ?? list[0] ?? null;
}
/**
 * 行（要求・業務の決まり・非機能）を割り当てた答える人の名前。非機能で「答える人」の列がある行は、その列の人（答える人の表に居る時だけ）。
 * ほかの行は、行が属するまとまりを「主に読むまとまり」に持つ人。割り当ての無い行は空の配列。
 * @returns {string[]}
 */
export function rowAssignees(model, definition) {
  const answerers = model.answerers ?? [];
  if (definition.kind === 'NF' && Object.hasOwn(definition.columns ?? {}, '答える人')) {
    const name = parseRespondent(definition.columns['答える人']).name;
    return answerers.filter(answerer => answerer.name === name).map(answerer => answerer.name);
  }
  const units = unitsOf(model, definition.id);
  return answerers.filter(answerer => units.some(unit => answerer.units.includes(unit))).map(answerer => answerer.name);
}
/**
 * 行に印を付けられる人の名前（割り当てた人。割り当ての無い行は依頼した人）。非機能の「答える人」の列に、答える人の表に無い名前が
 * 書いてある行は、誰にも出さない（依頼した人に回さない。空の配列。名前を表に足すか、列を直す）。
 */
export function rowAudience(model, definition) {
  const assigned = rowAssignees(model, definition);
  if (assigned.length) return assigned;
  if (definition.kind === 'NF' && parseRespondent(definition.columns?.['答える人'] ?? '').name !== null) return [];
  const requester = requesterOf(model);
  return requester ? [requester.name] : [];
}

/**
 * 中身の無い重い行か（重い観点の非機能の行で、値が空で、開いた未決に結ぶ）。中身はその未決の問いの答えで決まるので、
 * 印を付ける行として回答の画面に出さない（題だけの行に印を聞かない）。承認の止め（印の無い重い行）は変えない。
 */
export function isHollowHeavyRow(model, definition) {
  if (definition?.kind !== 'NF' || !HEAVY_NON_FUNCTIONAL_ASPECTS.includes(textOf(definition.columns?.['観点']) ?? '') || !blank(definition.columns?.['値'])) return false;
  return requirementIssues(model, definition.id).some(isOpenIssue);
}

/** 未決の行のどこかの列に、その書き出しの印への参照（画面の印 <12 桁>）があるか（印 × ？ を受けて立てた・印を足した未決）。 */
export const issueHasScreenMark = (issue, exportSha) => Object.values(issue.columns ?? {}).some(value => screenMarkReferences(value).includes(exportSha));

const placeOrder = (a, b) => (a.document === b.document ? a.line - b.line : compareCodePoints(a.document, b.document));
// 印 ？ の補足（取り込みが書く印の行の答え「？ 分からない: 補足」の補足）。
const UNSURE_MARK_PREFIX = /^？\s*(?:分からない)?\s*[:：]?\s*/;
const unsureNote = answer => String(answer.answer ?? '').trim().replace(UNSURE_MARK_PREFIX, '');
// 名の並びをつなぐ字（「受注担当と管理者に」「受注担当・管理者へ」）と、聞く相手を表す後ろの字（に・へ）。
const NAME_JOINER = /^(?:と|や|、|・)/;
// 聞く相手を表す後ろの字: 「に」「へ」（「も」を挟んでよい）の直後に、聞く・確かめる・相談する・尋ねる・問い合わせるなどの動詞が続く形だけ
// （「管理者に聞いて」「管理者へ問い合わせ」「管理者にも確かめてほしい」）。「管理者に渡す」「管理者に知らせる」「管理者に回す」は聞く相手でない。
const ADDRESSEE_MARK = /^(?:に|へ)も?(?:聞|訊|尋ね|確か|確認|相談|問い?合わ?せ|質問|照会)/;
// 聞く動詞の語幹の後の文字列（tail）は、同じ文の終わり（。．.！!？? と改行）までを見る（終わりが ？ ならそれも含める。問いの形を見るため）。
// 読点（、，,）では切らない（「依頼者に聞く、のではなく社長が決める」の「ではなく」を見落とさない。その代わり「依頼者に聞いて、それでも
// 分からなければ社長」のように、読点の後に譲歩などが続く文は名指しと読まない。止める側）。
const SENTENCE_REST = /^[^。．.！!？?\n]*[？?]?/;
// tail が TAIL_LIMIT 字を超える長い 1 文は、字面で読み切れないので名指しと読まない（止める側）。1 つの名で読む字数がこれで決まり、
// 句点の無い長い補足でも全体は補足の長さに比例する時間で終わる。
const TAIL_LIMIT = 200;
// 名の後に読む字数（に・へ・にも と聞く動詞の語幹の分のゆとりと、tail の上限を超えたと分かる 1 字）。
const ADDRESSEE_WINDOW = 16 + TAIL_LIMIT + 1;
// 一律の打ち消し・聞くかどうかの迷い・願いの打ち消し・無理や難しいは、tail の最初の読点までの句（clause）だけを見る（「依頼者に聞いてください、
// 私には分かりません」「依頼者に聞いて、どうするか決めてほしい」「依頼者に聞いて、無理なら社長に」は名指し）。「か」の直後の読点では切らない
// （「依頼者に聞くべきか、分からない」は迷い）。
const CLAUSE = /^(?:(?<=か)[、，,]|[^、，,])*/;
// 1 段目: 語幹の直後の活用。語幹の後の送り（聞「か」ない・確認「し」ない・確か「め」られない・確認「でき」ない）を挟む。
const INFLECTION = '(?:でき|[かきけさしせめれら]{0,3})';
// 聞くことが要る形（ないと・なければ・なきゃ・なくては・なくちゃ・ねば）。「ないと」の後が 決め（決められを除く）・言・思・考え・約束 の物
// （「聞かないと決めた」「聞かないと言われた」）は聞かないことの話なので含めない。
const MUST_ASK_FORM = '(?:ないと(?![、，,]?(?:決め(?!られ)|言|いわ|いっ|思|考え|約束))|なければ|なきゃ|なくては|なくちゃ|ねば)';
// 聞くことが要る形（「聞かないと分からない」「確認しなければ」「聞かなくてはいけません」）は名指し。これに合えば 1 段目の打ち消しは見ない。
const MUST_ASK = new RegExp(`^${INFLECTION}${MUST_ASK_FORM}`);
// 句の残り（聞くことが要る形の時はその後）に丁寧な打ち消し・ないで・ずに・なくて があれば名指しと読まない（「依頼者に聞くのではありません」
// 「依頼者に確認をしないで」「依頼者に聞いてもらわなくていい」「依頼者に聞かなければいけないとは思いません」）。「ませんか」は、
// 頼む語（もらえ・くれ・いただけ・頂け・おけ）の後の頼む形だけを除く（「依頼者に聞いてくれませんか」「依頼者に確認させてもらえませんか」は名指し。
// 「違いませんか」「ありませんか」「聞かないといけませんか」「確認しなければなりませんか」は打ち消しに数える）。
const NOT_ASKING_ANYWHERE = /ません(?!か)|(?<!もらえ|くれ|いただけ|頂け|おけ)ませんか|ないで|ずに|なくて/;
// 聞くことが要る形のすぐ後（読点 1 つまで）が、次の丁寧な形で文が終わる時は、その「ません」を打ち消しに数えない
// （「聞かないと分かりません」「聞かなくてはいけません」「確認しなければなりません」）。
const MUST_ASK_POLITE_END = /^[、，,]?(?:分かり|わかり|いけ|なり|決められ|決まり|判断でき|答えられ|進められ)ません(?:でした)?$/;
// 句の中の、聞くかどうかの迷い（聞くべきか分からない・聞いていいか分からない・聞くかどうか迷う・聞くかもしれない）、願いの打ち消し
// （聞いてほしくない・聞きたくありません）、できない・難しい（聞くのはとても無理・聞くのは難しい・困難・不可能）。
const NOT_ASKING_CLAUSE = [
  /か(?:どうか)?(?:[、，,]?(?:分か|わか|迷|決ま|決め|悩)|も(?:しれ|知れ))/,
  /(?:ほし|欲し|た)く(?:な|ありませ)/,
  /無理|難し|むずかし|困難|不可能/,
];
// 名指しでない 1 段目の形（聞く相手として書いていない）:
// - 動詞自身の打ち消し（聞かない・聞かず・聞かなかった・聞かなくて・聞かぬ・聞きません・確認できない・確かめられない）と、
//   聞いた状態の打ち消し（聞いてない・聞いていない・聞いていません・聞いてません）
// - 打ち消しの命令（聞くな）、比べる形（聞くより）、聞いてはいけない、聞かない状態（確認なし・確認抜き）、済んだ形（確認済み）
// - 過去の形（聞いた・確認した・聞きました）。ただし後が「ら」「い」「方」「ほう」「上で」「うえで」の物（聞いたら・聞きたい・
//   確認した方がよい・聞いたうえで）は聞く相手として書いたので名指しのまま。「聞いた話では」「聞いたが」「聞いた。」は名指しでない。
const NOT_ASKING_VERB = [
  new RegExp(`^${INFLECTION}(?:ない|ず|なかっ|なく|ぬ|ません)`),
  /^[いしめっ]?てい?(?:な|ませ)/,
  /^(?:く|する|める|る)な(?=$|[、，,\s]|と|って|よ)/,
  /^(?:く|する|める|る)より/,
  /^[いしめっ]?(?:ては|ちゃ)(?:いけ|なら|だめ|ダメ|駄目)/,
  /^(?:なし|無し|抜き|ぬき|済|ずみ)/,
  /^(?:[いしめっき]?た|[きしめ]?ました)(?!ら|い|方|ほう|上で|うえで)/,
];
// 2 段目: 同じ文の残り（tail 全体）にこれがあれば、聞くことが要る形でも名指しでない。
// - 打ち消し（聞くのではなく・聞くのじゃない）、助詞をはさむ打ち消し（確認はしない・確認をせずに・確認を取らない。ただし「確認をしないと
//   分からない」のように聞くことが要る形は除く）、つもりの打ち消し（聞くつもりはない）
// - 益が無い（意味が無い・意味は全くない・無駄・仕方が無い）、要らない（必要は無い・必要は特にございません・必要なし・不要・聞くまでもない・
//   聞くことはない・聞くことはできない・聞くのはやめたい）
// - 文全体の打ち消し（聞かなきゃいけないわけではありません・聞くべきではありませんか・聞かなければいけないとは思わない・
//   確認しなければならないとは限らない・聞かないといけないなんて思わない）
// - 譲歩の「ても」「でも」（聞いても分からない・聞いても無駄・聞くとでも思ったか）。「とても」「どうしても」は譲歩に数えない。後が「ら」の物（聞いてもらう）と、
//   後が「いい・よい・良い・構わない・かまわない」で、その直後が逆接の「が」でなく、同じ文のその後に「か」「けど」「けれど」「とは」「なんて」
//   「が、」「だろう」「かも」「？」が無い物（許し。聞いてみてもいい）は譲歩でない。「聞いてもいいか分からない」「聞いてもいいですか」
//   「聞いてもよいでしょうか」「聞いてもいいけど分からない」「聞いてもよいとは思わない」「聞いてもいいが社長が決める」
//   「聞いてもいいだろうと思うが自信がない」は譲歩に数える。
// 1 段目で名指しと決めた「ないと」「なければ」などは、ここのどれにも合わない（「では」「じゃ」「で」の後の「な」を見るので、送りの「ない」を拾わない）。
const NOT_ASKING_REST = [
  /(?:では|じゃ|で)な[くい]/,
  /(?:わけ|の|もの)?(?:では|じゃ)ありませ|とは(?:思わ|思い|思え|限ら|限り|言え|言わ|言っ)|なんて/,
  new RegExp(`[をはも](?:し|せ|取ら|取り|致さ|いたさ)(?!${MUST_ASK_FORM})(?:な|ず|ませ)`),
  /つもり[はがも]?(?:(?:無|な)い|ありませ)/,
  /(?:必要|意味)[はがも]?(?:全く|まったく|特に|別に|さほど)?(?:(?:無|な)い|ありませ|ござい?ませ)|(?:必要|意味)(?:なし|無し)/,
  /無駄|むだ|仕方[がは]?(?:(?:無|な)い|ありませ)|しょうがない|しかたない/,
  /不要|要らない|いらない|までも?(?:無|な)い|こと[はがも]?(?:無|な)い|こと[はがも]?(?:あり|でき)ませ|こと[はが]?でき(?:な|ず)/,
  /(?:の|こと)[をは]?(?:やめ|止め|避け|控え)/,
  /(?:(?<!と|どうし)て|で)も(?!ら|(?:いい|よい|良い|構わない|かまわない)(?!が|.*(?:か|けど|けれど|とは|なんて|が[、，,]|だろう|かも|[？?])))/,
];
/**
 * 名の後の「に」「へ」から始まる文字列（rest）が、その名を聞く相手として書いた形か。
 * ADDRESSEE_MARK（に・へ・にも の後に聞く動詞の語幹）に合い、語幹の後の同じ文の残り（tail）が次のどれにも当たらない時だけ名指しと読む。
 * 1. 聞くことが要る形（MUST_ASK）でなく、動詞の直後の活用が打ち消し・過去など（NOT_ASKING_VERB）。
 * 2. 最初の読点までの句（聞くことが要る形の時はその後）に ません（頼む形の ませんか を除く）・ないで・ずに・なくて（NOT_ASKING_ANYWHERE）が
 *    ある。ただし聞くことが要る形の後が「分かりません」「いけません」などで文が終わる時（MUST_ASK_POLITE_END）は数えない。
 * 3. 句の中に聞くかどうかの迷い・願いの打ち消し・無理や難しい（NOT_ASKING_CLAUSE）がある。
 * 4. 文の残りに、ではなく・文全体の打ち消し・益が無い・要らない・譲歩など（NOT_ASKING_REST）がある（聞くことが要る形でも見る）。
 * tail が TAIL_LIMIT 字を超える長い 1 文は名指しと読まない。字面で読むので、迷う形は名指しと読まない（？ を解かない、止める側）。
 */
function asksAddressee(rest) {
  const mark = ADDRESSEE_MARK.exec(rest);
  if (!mark) return false;
  const tail = SENTENCE_REST.exec(rest.slice(mark[0].length, mark[0].length + TAIL_LIMIT + 1))[0];
  if (tail.length > TAIL_LIMIT) return false;
  const clause = CLAUSE.exec(tail)[0];
  const must = MUST_ASK.exec(tail);
  if (!must && NOT_ASKING_VERB.some(pattern => pattern.test(tail))) return false;
  const politeEnd = must !== null && MUST_ASK_POLITE_END.test(tail.slice(must[0].length));
  if (!politeEnd && NOT_ASKING_ANYWHERE.test(clause.slice(must ? must[0].length : 0))) return false;
  if (NOT_ASKING_CLAUSE.some(pattern => pattern.test(clause))) return false;
  return !NOT_ASKING_REST.some(pattern => pattern.test(tail));
}
/**
 * ？ の補足で名指しされた答える人（聞く相手として書いた名。印を付けた本人は除く）。
 * 名指しは、答える人の表の名前の全体の直後に「に」「へ」と聞く相手と分かる動詞（聞く・確かめる・相談する・尋ねる・問い合わせるなど）が
 * 続く形と、名を と・や・、・・ でつないだ並びの最後に同じ形が続く形（並びの全員）だけ。「管理者だけ」「管理者が」「受注担当なので」
 * 「管理者に渡す」のように、聞く相手でなく名が出るだけの物と、略した名は名指しにしない。
 * 動詞の後が打ち消し・過去・譲歩の形（「管理者に聞かない」「管理者に聞いた話では」「管理者に聞くのではなく」「管理者に聞いても無駄」）も
 * 名指しにしない（asksAddressee。迷う形は名指しと読まない側に倒す）。「管理者に聞かないと分からない」「管理者に聞いてもらえませんか」は名指し。
 * 同じ所に合う名が複数ある時は長い名を先に取る（「依頼者の代理」を「依頼者」と読まない）。
 */
function namedAnswerers(note, names, self) {
  const text = String(note ?? '');
  const sorted = [...new Set(names)].filter(Boolean).sort((a, b) => b.length - a.length || compareCodePoints(a, b));
  const nameAt = index => sorted.find(name => text.startsWith(name, index)) ?? null;
  const found = [];
  let index = 0;
  while (index < text.length) {
    const first = nameAt(index);
    if (!first) { index += 1; continue; }
    const chain = [first];
    let end = index + first.length;
    for (;;) {
      const joiner = NAME_JOINER.exec(text.slice(end));
      const next = joiner ? nameAt(end + joiner[0].length) : null;
      if (!next) break;
      chain.push(next);
      end += joiner[0].length + next.length;
    }
    const rest = text.slice(end, end + ADDRESSEE_WINDOW);
    if (asksAddressee(rest)) for (const name of chain) if (name !== self && !found.includes(name)) found.push(name);
    index = end;
  }
  return found;
}
export { namedAnswerers };
/**
 * 1 つの行の印（screenMarkState の people）から、？ で名指しして回した相手を読む。回答用紙（誰の画面に出すか）と点検（未決を立てる案内）が同じ物を使う。
 *   to(人)       今の文への、解けていない ？ で、ほかの答える人を 1 人だけ名指しした時のその名（でなければ null）
 *   mutual       2 人が互いに名指ししている
 *   waiting(人)  名指しされた人が、今の文にまだ印を付けていない（互いの名指しを除く）
 */
export function markPasses(people) {
  const to = person => {
    const own = people.find(entry => entry.person === person && entry.via === 'mark');
    return own && own.mark === '？' && own.current && !own.resolved && (own.named ?? []).length === 1 ? own.named[0] : null;
  };
  const mutual = people.some(entry => { const name = to(entry.person); return name !== null && to(name) === entry.person; });
  return { to, mutual, waiting: person => { const name = to(person); return name !== null && !mutual && !people.some(entry => entry.person === name && entry.current); } };
}

/**
 * 画面の印を、行（ID）ごと・答えた人ごとに集める（点検・承認の止め・承認の 1 枚・回答用紙が同じこの関数で数える）。
 * - 印は、取り込みの節の表の文の指紋の列（MARK_PRINT_COLUMN。取り込みが書く、印を付けた時の行の文の指紋）と、今の行の文の指紋
 *   （markRowFingerprint）が合う時だけ current（今の文に合う）とする。指紋は節の中にあるので、節の sha256（取り込みの記録）が守る。
 *   指紋の列の無い前の取り込みの節の印は文を見ずに current とする（互換）。指紋の列のある節で、その行の指紋が無いか違う印は current にしない。
 * - 答えた人（回答の記録の行の答えた人の列）ごとに、その人の印から 1 つを取る（取り込みの順で、ほかの人の印を上書きしない。
 *   「後」は文書のパスと行の順。取り込みは節を後ろに足すので、後の取り込みほど後）:
 *   1. 今の文に合う印があれば、そのうち最も後の物（同じ文への ○ の後の × は × が勝つ。今の文への × は、後で別の文に ○ を付けても、
 *      文が戻れば × のまま）。
 *   2. 1 が ○ でも、それより後の別の書き出しで、今の文に合わない印 × ？ を付けていれば、その最も後の物を取り、against（止める）とする
 *      （今の文への ○ の後に別の文を否定した人の ○ は、文が戻っても数えない）。同じ書き出しの中の今の文に合わない印は見ない
 *      （1 枚の書き出しの中では、今の文に合う印を優先する）。
 *   3. 今の文に合う印が無ければ、最も後の物（current でないので、確かめたことに数えない）。
 * - × ？ は、その印の書き出しの印を持つ未決（行に結ぶ物）が閉じ、その未決に答える人の照合の通った画面の決まった答えがある時に resolved。
 * - ？ は、補足（「？ 分からない: 補足」）で名指しされた答える人（聞く相手として書いた名。namedAnswerers。本人でない人。
 *   聞く動詞の後が打ち消し・過去・譲歩・「ではなく」の形の名は名指しでなく、迷う形は名指しと読まない）の全員の
 *   この行の印（上で取った物）が、今の文に合う ○ で、今の文に合う × が誰にも無い時にも resolved（取り込みの順に依らない）。名指しされた人の × は
 *   その人の × として残る。× は名指しで解かない。
 * - 出どころの「画面の答え <印> <問いの ID>」で数える物（screenAnswerRows の counts）は、その答えた人の今の文に合う ○ と同じに数える。
 *   出どころの「画面の言葉 <印> <場所>」で数える物（screenSentenceRows の counts。人が書いた 1 文をそのまま使った行）も同じ。
 *   書いた人がその行に印を付けられる人でない時（handsBack）は、今の文への ？ でその人を名指しした人が居る時だけ、同じに数える
 *   （「その人に聞いて」と言われたその人が、もうこの文をそのまま書いている。同じ文をもう一度聞かない）。
 * - 行を確かめた（confirmed）: current の ○ が 1 人以上あり、current か against で resolved でない × ？ が無い。
 * @param {object} model  parseRequirementSet の結果
 * @param {{ verified?: { document: string, start: number, end: number }[], accept?: (answer: object) => boolean }} [options]
 *   verified は照合の通った節（× ？ の解けと、画面の答えから書いた行に使う）。accept は数える印の行（既定は全部）。
 * @returns {Map<string, { id: string, confirmed: boolean, people: { person: string|null, mark: string, exportSha: string, document: string, line: number,
 *   via: 'mark'|'answer', fingerprinted: boolean, current: boolean, against: boolean, resolved: boolean }[] }>}  行の印か数える画面の答えのある ID だけ
 */
export function screenMarkState(model, { verified = [], accept = () => true } = {}) {
  const lookup = screenAnswerLookup(model, verified);
  const answererNames = (model.answerers ?? []).map(answerer => answerer.name);
  const collected = new Map(); // ID → (答えた人 → 印の一覧)
  const add = (id, entry) => {
    if (!collected.has(id)) collected.set(id, new Map());
    const people = collected.get(id);
    if (!people.has(entry.person)) people.set(entry.person, []);
    people.get(entry.person).push(entry);
  };
  for (const answer of model.answers) {
    if (!isImportedMarkRow(answer) || !accept(answer)) continue;
    const definition = model.definitions[answer.id];
    const fingerprinted = Object.hasOwn(answer.columns, MARK_PRINT_COLUMN);
    const current = !fingerprinted || (definition !== undefined && textOf(answer.columns[MARK_PRINT_COLUMN]) === markRowFingerprint(definition));
    const mark = textOf(answer.columns[MARK_COLUMN]);
    const person = textOf(answer.answeredBy);
    add(answer.id, { person, mark, exportSha: textOf(answer.columns[EXPORT_COLUMN]),
      document: answer.document, line: answer.line, via: 'mark', fingerprinted, current, against: false, resolved: false,
      ...(mark === '？' ? { named: namedAnswerers(unsureNote(answer), answererNames, person), said: unsureNote(answer) } : {}) });
  }
  for (const definition of Object.values(model.definitions)) {
    if (!['REQ', 'BR', 'NF'].includes(definition.kind)) continue;
    for (const row of screenAnswerRows(model, definition, verified)) {
      if (!row.counts) continue;
      add(definition.id, { person: row.person, mark: '○', exportSha: row.exportSha, document: row.answer.document, line: row.answer.line, via: 'answer', fingerprinted: false, current: true, against: false, resolved: false });
    }
    for (const row of screenSentenceRows(model, definition, verified)) {
      const askedFor = () => [...(collected.get(definition.id)?.values() ?? [])].some(entries => entries.some(entry => entry.mark === '？' && entry.current && entry.person !== row.person && entry.named?.includes(row.person)));
      if (!row.counts && !(row.handsBack && askedFor())) continue;
      add(definition.id, { person: row.person, mark: '○', exportSha: row.exportSha, document: row.document, line: row.line, via: 'answer', fingerprinted: false, current: true, against: false, resolved: false });
    }
  }
  const lastOf = list => list.reduce((a, b) => (placeOrder(a, b) < 0 ? b : a));
  // 答えた人の印の一覧から 1 つを取る（上の 1〜3）。
  const pick = entries => {
    const currents = entries.filter(entry => entry.current);
    if (!currents.length) return lastOf(entries);
    const chosen = lastOf(currents);
    if (chosen.mark !== '○') return chosen;
    const denied = entries.filter(entry => !entry.current && entry.mark !== '○' && entry.exportSha !== chosen.exportSha && placeOrder(chosen, entry) < 0);
    return denied.length ? { ...lastOf(denied), against: true } : chosen;
  };
  const state = new Map();
  for (const [id, byPerson] of [...collected].sort((a, b) => compareIds(a[0], b[0]))) {
    const people = new Map([...byPerson].map(([person, entries]) => [person, pick(entries)]));
    const list = [...people.values()].sort(placeOrder).map(entry => {
      if (entry.mark === '○') return entry;
      // ？ の名指しの解け: 補足で名指しされた全員の、この行の印が今の文に合う ○ で、誰にも今の文に合う × が無い。
      // 名指しされた人の印が 1 人でも無いか、○ でなければ（against を含む）解けない。
      const names = entry.named ?? [];
      const named = names.map(name => people.get(name));
      const byNamed = entry.mark === '？' && names.length > 0 && named.every(other => other && other.current && other.mark === '○')
        && !named.some(other => other && other.current && other.mark === '×');
      const resolved = byNamed || requirementIssues(model, id).some(issue => !isOpenIssue(issue) && issueHasScreenMark(issue, entry.exportSha) && lookup(issue.id, issue.answerer.name));
      return { ...entry, resolved };
    });
    const confirmed = list.some(entry => entry.current && entry.mark === '○') && !list.some(entry => (entry.current || entry.against) && entry.mark !== '○' && !entry.resolved);
    state.set(id, { id, confirmed, people: list });
  }
  return state;
}
/**
 * 担当の人が ？ で書いた本人を名指しして任せ、書いた本人の文でその人の ○ と数えた行。承認する人が、担当の人が「分からない」とした事と、
 * 書いた全文を読めるように、承認の 1 枚に出す（元の列だけでは「書いた人の答え」としか見えない）。
 * @returns {{ id: string, text: string, person: string, place: string, full: string, asked: { person: string|null, said: string, exportSha: string }[] }[]}
 */
export function handedBackRows(model, verified = [], markState = screenMarkState(model, { verified })) {
  return [...markState.values()].flatMap(state => {
    const definition = model.definitions[state.id];
    if (!definition || !adopted(definition)) return [];
    const row = screenSentenceRows(model, definition, verified).find(entry => entry.handsBack);
    // 書いた本人の ○ が今も数えられている時だけ（本人が後で × を付けた行は、決まりに数えていない）。
    const counted = row && state.people.some(entry => entry.current && entry.mark === '○' && entry.person === row.person);
    const asked = counted ? state.people.filter(entry => entry.mark === '？' && entry.current && entry.named?.includes(row.person)) : [];
    return asked.length ? [{ id: state.id, text: row.sentence, person: row.person, place: row.place, full: row.full, asked: asked.map(({ person, said, exportSha }) => ({ person, said, exportSha })) }] : [];
  });
}
// 行を画面で確かめたか（screenMarkState の confirmed）。
const confirmedIn = (state, id) => state.get(id)?.confirmed === true;
// 出どころが、数えた ○ の書き出しの印（画面の印）か、数えた画面の答え（画面の答え）を指すか（AI の提案だけの合意の点検）。
const sourceCitesConfirmation = (state, definition) => {
  const references = new Set(screenMarkReferences(definition.source));
  return (state.get(definition.id)?.people ?? []).some(entry => entry.current && entry.mark === '○' && (entry.via === 'answer' || references.has(entry.exportSha)));
};

/**
 * 印 × ？ を受けて立てた未決（行に結ぶ未決で、その行の × ？ の印の行の書き出しの印を持つ物）。回答用紙が、その未決の答える人の
 * 画面でその行を伏せない（× ？ を受けた未決に結ぶ行を伏せない）のに使う。
 * @returns {object[]}  未決の行
 */
export function markedIssuesOf(model, id) {
  const exports = new Set(model.answers.filter(answer => answer.id === id && isImportedMarkRow(answer) && textOf(answer.columns[MARK_COLUMN]) !== '○')
    .map(answer => textOf(answer.columns[EXPORT_COLUMN])));
  if (!exports.size) return [];
  return requirementIssues(model, id).filter(issue => [...exports].some(exportSha => issueHasScreenMark(issue, exportSha)));
}

/** 未決に画面からの答えがあるか（回答の記録の行で、版の列が空でなく、答えがあり、未決の列か ID の列がその未決）。 */
export function hasScreenAnswer(model, issueId) {
  // 印の行（後で決めてよいかの ○ × ？）は問いの答えに数えない。
  return model.answers.some(answer => !blank(answer.columns[SCREEN_ANSWER_COLUMN]) && !blank(answer.answer) && !isImportedMarkRow(answer)
    && (answer.issues.includes(issueId) || answer.id === issueId));
}

// 要求に結ぶ未決（要求の行が指す未決と、要求を指す未決の行）。前提の印の反映の点検も、同じ結び方で見る。
function requirementIssues(model, id) {
  const ids = new Set();
  for (const reference of model.definitions[id]?.references ?? []) if (kindOf(reference.id) === 'ISS') ids.add(reference.id);
  for (const entry of model.incoming[id] ?? []) if (kindOf(entry.id) === 'ISS') ids.add(entry.id);
  return [...ids].sort(compareIds).map(issueId => model.issues.find(issue => issue.id === issueId)).filter(Boolean);
}
// 機能がデータを作・直・消するか（機能とデータの対応の表）。
function functionWritesData(model, functionId) {
  return Boolean(model.dataMatrix?.rows.some(row => row.function === functionId && Object.values(row.cells).some(marks => marks.some(mark => DATA_WRITE.test(mark)))));
}

/**
 * 段 2 の追跡で見る「重要な要求」か。理由: must（優先度が必須）、heavy-issue（開いている重い未決か戻せない未決に結ぶ）、
 * data-write（機能とデータの対応で作・直・消をする機能に結ぶ）、sensitive-kind（種類が権限・セキュリティ・個人情報・記録・移行）。
 * @returns {{ critical: boolean, reasons: string[] }}
 */
export function requirementCriticality(model, id) {
  const definition = model.definitions[id];
  if (!definition || definition.kind !== 'REQ') throw new RangeError(`要求の定義が無い: ${id}`);
  const reasons = [];
  if (/^必須/.test(textOf(definition.columns['優先度']) ?? '')) reasons.push('must');
  if (requirementIssues(model, id).some(issue => isOpenIssue(issue) && issueWeight(model, issue.id).heavy)) reasons.push('heavy-issue');
  if ((model.incoming[id] ?? []).some(entry => kindOf(entry.id) === 'FN' && functionWritesData(model, entry.id))) reasons.push('data-write');
  if (SENSITIVE_REQUIREMENT_KIND.test(requirementKind(definition) ?? '')) reasons.push('sensitive-kind');
  return { critical: reasons.length > 0, reasons };
}

/** 未決の承認の列が「止める（全部）」か「止める（まとまり名…）」として読めるか。 */
export const approvalReadable = issue => issue.approval.stops === true && (issue.approval.scope === 'all' || issue.approval.scope === 'units');
/** 未決の承認の列が読めない（止めない でなく、止める（全部）・止める（まとまり名…）でもない。空・括弧の無い 止める など）。 */
export const approvalUnreadable = issue => issue.approval.stops !== false && !approvalReadable(issue);
// 決める時が明示して後回しの物（ほかは、空・— を含めて作る前と見る）。
const DEFERRED_WHEN = /^(?:試作を見て|使い始める前)/;
/** 未決の決める時が作る前か（「試作を見て」「使い始める前」と明示された物だけが後回し。空・— は作る前）。 */
export const decidedBeforeBuild = issue => !DEFERRED_WHEN.test(String(issue.when ?? '').trim());
/**
 * 後で決める重い未決か: 開いていて重く（issueWeight）、決める時が作る前でなく、承認の列が「止めない」。
 * その未決に答える人の画面に「〈ID〉は〈決める時〉に決めてよい」の印の行を出し、照合の通った ○ が無ければ承認を止める。
 */
// 承認の列から来る重さ（blocks-start）を除くと軽い未決か（止めるにした軽い未決の数）。重い非機能の観点の行に結ぶ未決は、承認の列を
// 除いても重い（permission-privacy）ので、ここで軽いと数えない。道具が重い問いとして立てた未決のうち、結ぶ行から重さが出ない物
// （骨子の未決・重い依頼の問い。isToolRaisedHeavyIssue）も、止めを AI が増やした物ではないので数えない。
// 重さ（issueWeight）と止める・止めないの判定は変えない。
const lightApartFromStop = (model, issueId) => !issueWeight(model, issueId).reasons.some(reason => reason !== 'blocks-start')
  && !isToolRaisedHeavyIssue(model, model.issues.find(row => row.id === issueId));
export const isDeferredHeavyIssue = (model, issue) => isOpenIssue(issue) && !decidedBeforeBuild(issue) && issue.approval.stops === false && issueWeight(model, issue.id).heavy;
/**
 * 後で決めてよいことを、その未決に答える人が画面で確かめたか（screenMarkState の印のうち、答える人の、指紋のある今の文
 * （決める時と題）に合う ○ があり、今の文に合う × ？ が残っていない）。markState は照合の通った節だけで集めた物を渡す。
 */
export function deferralConfirmed(markState, issue, deferrals = null) {
  // 道具が依頼から立てた問いは、答える人の「決まらないまま作り始めてよい」の答えだけを数える（askedNow。印の ○ は、依頼の承認も期限の関門も数えない）。
  if (isRequestRaisedIssue(issue)) return deferralState(issue, deferrals?.get(issue.id) ?? null).counts;
  const people = (markState.get(issue.id)?.people ?? []).filter(entry => entry.via === 'mark' && entry.fingerprinted && entry.current);
  const answerer = issue.answerer?.name ?? null;
  if (answerer === null || people.some(entry => entry.mark !== '○')) return false;
  // 印の ○ か、答える人の「決まらないまま作り始めてよい」の答えで、未決の行の 3 列と合う物（deferralState）。
  return people.some(entry => entry.mark === '○' && entry.person === answerer) || deferralState(issue, deferrals?.get(issue.id) ?? null).counts;
}

// ---- 「分からない」の続き（決まらないまま作り始めてよいか） ----
/** いつまで（未決の「決める時」の列に書く語）。 */
export const DEFER_WHENS = Object.freeze(['試作を見て', '使い始める前']);
/** 「決まらないまま作り始めてよい」の答えの文の頭（取り込みが回答の記録に書く形。期限の関門が、後回しの答えの跡として探す）。 */
export const DEFER_YES_TRACE = '決まらないまま作り始めてよい（いつまで: ';
const DEFER_NO_TEXT = `${UNKNOWN_ANSWER}。決まらないまま作り始めるのはよくない（先に決めたい）`;
const DEFER_YES = new RegExp(`^${UNKNOWN_ANSWER}。決まらないまま作り始めてよい（いつまで: (${DEFER_WHENS.join('|')})。決める人: ([^。]+)。それまでの扱い: (.+)）$`);
/**
 * 取り込みが回答の記録に書く、「分からない」の続きの答えの文（選んだ答えの側。「分からない」で始まるので、決まった答えには数えない）。
 * @param {{ ok: boolean, when?: string, who?: string, until?: string }} defer
 */
export const deferAnswer = defer => (defer.ok
  ? `${UNKNOWN_ANSWER}。${DEFER_YES_TRACE}${defer.when}。決める人: ${String(defer.who).trim()}。それまでの扱い: ${String(defer.until).trim()}）`
  : DEFER_NO_TEXT);
/** 続きの答えの文を読み戻す（補足は除く）。続きの答えでなければ null。 */
export function parseDeferAnswer(answer) {
  const chosen = chosenPart(answer).trim();
  if (chosen === DEFER_NO_TEXT) return { ok: false };
  const match = DEFER_YES.exec(chosen);
  return match ? { ok: true, when: match[1], who: match[2].trim(), until: match[3].trim() } : null;
}
/**
 * 未決ごとの、答える人の最も新しい画面の答え（照合の通った節。印の行は除く）が続きの答えなら、その中身。
 * 答える人でない人の答えは見ない。最も新しい答えが続きの答えでない（ただの「分からない」・決まった答え）未決は入らない。
 * 骨子の直しの問いも入らない（依頼の承認は、依頼した人が前と後のどちらかを決めるまで断る。後で決めると数えると、問いが画面から消えて進めなくなる）。
 * @returns {Map<string, { ok: boolean, when?: string, who?: string, until?: string, person: string, exportSha: string|null }>}
 */
export function screenDeferrals(model, verified = []) {
  const latest = new Map();
  for (const answer of model.answers) {
    if (!insideSections(answer, verified) || isImportedMarkRow(answer) || blank(answer.answer)) continue;
    const issue = model.issues.find(row => row.id === answer.id);
    if (!issue || isBriefAmendTitle(issue.title) || issue.answerer?.name == null || textOf(answer.answeredBy) !== issue.answerer.name) continue;
    // 答えた時の題が今の題と違う答えは、その未決への答えと数えない（どの組でも。後回しの答えを書くのは、題の全文を節に書く取り込みだけ）。
    if (!answeredSameTitle(model, answer)) continue;
    const before = latest.get(answer.id);
    if (!before || placeOrder(before, answer) < 0) latest.set(answer.id, answer);
  }
  const found = new Map();
  for (const [id, answer] of latest) {
    const parsed = parseDeferAnswer(answer.answer);
    if (parsed) found.set(id, { ...parsed, person: textOf(answer.answeredBy), exportSha: textOf(answer.columns[EXPORT_COLUMN]) });
  }
  return found;
}
/**
 * 回答の画面で、問いそのものを今聞く未決か。決める時が作る前の物と、道具が依頼から立てた問い（isRequestRaisedIssue）のうち、決める時が後ろなのに、
 * 答える人の「決まらないまま作り始めてよい」の答えと合わない物。後ろへ動かしたのは AI で、人はまだ答えていない。「決めてよい」の ○ だけを
 * もらっても、依頼の承認は答えの無い問いと数え、期限の関門にも入らないので、進めなくなる。
 * @param {Map<string, object>} deferrals  screenDeferrals の結果
 */
export const askedNow = (issue, deferrals) => decidedBeforeBuild(issue) || (isRequestRaisedIssue(issue) && !deferralState(issue, deferrals.get(issue.id) ?? null).counts);
const recommendationCell = issue => String(Object.entries(issue.columns ?? {}).find(([name]) => name.startsWith('仮の答え'))?.[1] ?? '').trim();
/**
 * 続きの「よい」の答えを、未決の行の 3 列と照らす（決める時 = いつまで、決める人 = 誰が決めるか、仮の答えの列の先頭 = それまでの扱い。
 * どれも 1 字も変えない）。「いつまでに」の列は照らさない。problems は、合わない列の直し方（人が読む文）。
 * @returns {{ counts: boolean, problems: string[] }}
 */
export function deferralState(issue, deferral) {
  if (!deferral || deferral.ok !== true) return { counts: false, problems: [] };
  const problems = [];
  if (String(issue.when ?? '').trim() !== deferral.when) problems.push(`決める時の列を「${deferral.when}」にする`);
  if (String(issue.decider ?? '').trim() !== deferral.who) problems.push(`決める人の列を「${deferral.who}」にする`);
  if (!recommendationCell(issue).startsWith(deferral.until)) problems.push(`仮の答えの列の先頭を「${deferral.until}」にする（その後ろに理由を足してよい）`);
  return { counts: problems.length === 0, problems };
}
/**
 * 期限の関門が見る問い: 照合の通った取り込みの節の「決まらないまま作り始めてよい」の答え（問いの ID ごとに、最も新しい物）のうち、
 * その答えの中の「いつまで」が whens のどれかで、その後に、画面の決まった答えも「よくない（先に決めたい）」の答えも無い物。
 * 正本の未決の行（決める時・答える人・状態・題）は見ない。行を消しても、書き換えても、状態を「決定」にしても外れない。
 * 外れるのは、後の画面の答えだけ。印の ○ で確かめた未決・欄だけ書いた未決・後回しの答えの形でない答えは入れない。
 * @param {string[]} whens  期限を過ぎた「いつまで」（画面の承認は「試作を見て」、使い始める前の確かめは「試作を見て」と「使い始める前」）
 * @returns {{ id: string, title: string, when: string, decider: string|null, person: string|null, row: 'open'|'closed'|'missing', document: string, line: number }[]}
 */
export function deferredIssuesDue(model, verified = [], whens = []) {
  const byId = new Map();
  for (const answer of model.answers) {
    if (!insideSections(answer, verified) || isImportedMarkRow(answer) || blank(answer.answer)) continue;
    byId.set(answer.id, [...(byId.get(answer.id) ?? []), answer]);
  }
  const due = [];
  for (const [id, list] of byId) {
    let origin = null;
    for (const answer of [...list].sort(placeOrder)) {
      const parsed = parseDeferAnswer(answer.answer);
      if (parsed?.ok) origin = { ...parsed, answer };
      // 「よくない」の答えと、画面の決まった答えは、後回しを終わらせる（ただの「分からない」・「ほかの人に聞く」は終わらせない）。
      // 終わらせるのは、後回しの時と同じ題への答えで、答えた人が、後回しにした本人・今その問いの答える人・後回しの答えの中の決める人のどれかの時だけ
      // （ID を別の問いに使い回した行への答え・関係の無い人の答えでは終わらない）。
      else if (origin && (parsed || !UNDECIDED_ANSWER.test(answer.answer)) && titleKey(answeredTitle(answer)) === titleKey(answeredTitle(origin.answer))
        && [textOf(origin.answer.answeredBy), model.issues.find(row => row.id === id)?.answerer?.name ?? null, origin.who ?? null].includes(textOf(answer.answeredBy))) origin = null;
    }
    if (!origin || !whens.includes(origin.when)) continue;
    const issue = model.issues.find(row => row.id === id) ?? null;
    due.push({ id, title: textOf(origin.answer.question) ?? issue?.title ?? '—', when: origin.when, decider: origin.who ?? null, person: textOf(origin.answer.answeredBy) ?? null,
      row: !issue ? 'missing' : isOpenIssue(issue) ? 'open' : 'closed', document: issue?.document ?? origin.answer.document, line: issue?.line ?? origin.answer.line });
  }
  for (const rest of splitRestDue(model, verified, whens)) if (!due.some(row => row.id === rest.id)) due.push(rest);
  return due.sort((a, b) => compareIds(a.id, b.id));
}
/** 未決の「それまでの扱い」（仮の答えの列の文）。 */
export const deferralHandling = issue => recommendationCell(issue) || '—';

/**
 * 受入条件を「まだ書けない」と数える行か（先頭のコメントの「受入条件をまだ書けない行」）。
 * @returns {{ stopping: string[], sameUnit: string[] }|null}  除く時は、承認を止める未決と、まとまりに結ぶ止めない未決の ID。除かない時は null。
 */
export function acceptancePending(model, id) {
  const definition = model.definitions[id];
  if (!definition || definition.status === AGREED) return null;
  const rowUnits = definition.unit ? [definition.unit] : unitsOf(model, id);
  // 行の直接の隣（行が指す定義と、行を指す定義。目標・問い・未決は除く）。
  const neighbors = new Set([...definition.references.map(reference => reference.id), ...(model.incoming[id] ?? []).map(entry => entry.id)]
    .filter(other => other !== id && !NOT_NEIGHBOR_KINDS.includes(kindOf(other))));
  const stopping = [], sameUnit = [];
  for (const issue of requirementIssues(model, id)) {
    if (!isOpenIssue(issue)) continue;
    if (approvalReadable(issue) && (issue.approval.scope === 'all' || issue.approval.units.some(unit => rowUnits.includes(unit)))) { stopping.push(issue.id); continue; }
    if (!rowUnits.length) continue;
    // (2) 未決が結ぶ別の定義が行の直接の隣で、その隣が行のまとまりにある時だけ（同じまとまりの、行と関係の無い定義は数えない）。
    const others = issueLinks(model, issue.id).filter(other => other !== id && neighbors.has(other));
    if (others.some(other => unitsOf(model, other).some(unit => rowUnits.includes(unit)))) sameUnit.push(issue.id);
  }
  return stopping.length || sameUnit.length ? { stopping, sameUnit } : null;
}
const pendingDetail = (label, id, pending) => `${label} ${id} の受入条件はまだ無い（未決が決まった時に書く。${[
  pending.stopping.length ? `承認を止める未決: ${pending.stopping.join('、')}` : null,
  pending.sameUnit.length ? `承認を止めない未決: ${pending.sameUnit.join('、')}。この行の受入条件が無いまま、まとまりを承認できる` : null,
].filter(Boolean).join('。')}）`;

function compareEntries(order) {
  const rank = new Map(order.map((code, index) => [code, index]));
  return (a, b) => (rank.get(a.code) - rank.get(b.code))
    || (a.document === b.document ? 0 : a.document === null ? -1 : b.document === null ? 1 : compareCodePoints(a.document, b.document))
    || ((a.line ?? -1) - (b.line ?? -1))
    || (a.id === b.id ? 0 : a.id === null ? -1 : b.id === null ? 1 : compareIds(a.id, b.id))
    || compareCodePoints(a.detail ?? '', b.detail ?? '');
}

/**
 * 正本の組を点検する。
 * @param {{ files: { path: string, text: string }[], model: import('./requirements-model.mjs').RequirementModel, tier: 2|3 }} input
 *   files は正本の組のフォルダーからの相対パスと中身（形の検査に使う）。model は parseRequirementSet(files) の結果。
 * @returns {{ errors: Entry[], notices: Entry[] }}  Entry は { code, document, line, id, detail }（無い物は null）。
 */
export function checkRequirements({ files, model, tier, answerImportRecord = null } = {}) {
  if (!REQUIREMENT_TIERS.includes(tier)) throw new RangeError(`点検の段は 2 か 3（受け取った値: ${String(tier)}）。`);
  if (!Array.isArray(files)) throw new TypeError('checkRequirements の files は [{ path, text }] の配列です。');
  if (!model || typeof model !== 'object' || !model.definitions) throw new TypeError('checkRequirements の model は parseRequirementSet の結果です。');
  // 画面の印は、取り込みの節の全部の印の行を数える（指紋は節の表の列から読む。× ？ の解けと画面の答えは照合の通った節だけ）。
  // answerImportRecord（取り込みの記録の中身）を渡さない時は、照合の通った節が無いので × ？ は解けない。
  const imports = answerImportRecord === null ? { sections: [], verified: [] } : checkAnswerImports({ files, model, recordText: answerImportRecord });
  const markState = screenMarkState(model, { verified: imports.verified });
  const errors = [], notices = [];
  const entry = (code, document = null, line = null, id = null, detail = null) => ({ code, document, line, id, detail });
  const fail = (...args) => errors.push(entry(...args));
  const notice = (...args) => notices.push(entry(...args));
  const definitions = Object.values(model.definitions);
  const issueById = new Map(model.issues.map(issue => [issue.id, issue]));
  const partByDocument = new Map(model.documents.map(document => [document.path, document.part]));
  const unitNames = new Set(model.units.map(unit => unit.name));
  const answererNames = new Set(model.answerers.map(answerer => answerer.name));

  // 1. ID の重複と、定義の無い ID への参照。
  for (const duplicate of model.duplicates) {
    const [first, ...rest] = duplicate.places;
    for (const place of rest) fail('duplicate-id', place.document, place.line, duplicate.id, `${duplicate.id} の定義が 2 か所以上（先の定義: ${first.document} の ${first.line} 行目）`);
  }
  for (const reference of model.undefinedReferences) {
    fail('undefined-reference', reference.document, reference.line, reference.id, `定義の無い ID ${reference.id} を指している${reference.column ? `（列: ${reference.column}）` : ''}`);
  }

  // 2. 形 3 の文法（形の検査の error）。
  for (const file of [...files].sort((a, b) => compareCodePoints(String(a.path), String(b.path)))) {
    const path = String(file.path).replaceAll('\\', '/');
    if (documentFormat(file.text) !== 3) continue;
    for (const finding of productDocumentShape(file.text, 'requirements', `${FORMAT3_DIRECTORY}/${path}`)) {
      if (finding.level === 'error') fail('form3-grammar', path, finding.line ?? null, null, `${finding.code}: ${finding.message}`);
    }
  }

  // 3. 決まっていない語があるのに、開いている未決を指していない表の行。
  for (const table of model.tables) {
    if (['未決', '回答の記録'].includes(partByDocument.get(table.document))) continue;
    for (const row of table.rows) {
      const words = [];
      row.cells.forEach((cell, index) => {
        if (table.header[index] === SOURCE_COLUMN) return;
        const match = UNDECIDED_WORDS.exec(cell);
        if (match) words.push(match[0]);
      });
      if (!words.length) continue;
      const pointsOpenIssue = row.cells.some(cell => parseRelationCell(cell, ['ISS']).some(reference => isOpenIssue(issueById.get(reference.id))));
      if (pointsOpenIssue) continue;
      const idIndex = table.header.findIndex(cell => cell === 'ID' || cell.endsWith('ID'));
      const id = idIndex >= 0 && /^[A-Z]+-\d+$/.test(row.cells[idIndex]) ? row.cells[idIndex] : null;
      fail('undecided-without-issue', table.document, row.line, id, `「${[...new Set(words)].join('」「')}」があるのに、開いている未決（ISS）を指していない: ${row.cells[0]}`);
    }
  }
  // 1 件 1 文書（要求の文書）の欄も、表の行と同じに見る（欄は表の行の列と同じ名前。場所は最初に語のあった欄の行）。
  for (const { definition, document } of idDocumentDefinitions(model)) {
    const words = [];
    let line = null;
    for (const [name, text] of Object.entries(definition.columns)) {
      if (name === SOURCE_COLUMN) continue;
      const match = UNDECIDED_WORDS.exec(text);
      if (!match) continue;
      words.push(match[0]);
      line ??= document.fieldLines?.[name] ?? definition.line;
    }
    if (!words.length) continue;
    if (Object.values(definition.columns).some(text => parseRelationCell(text, ['ISS']).some(reference => isOpenIssue(issueById.get(reference.id))))) continue;
    fail('undecided-without-issue', document.path, line, definition.id, `「${[...new Set(words)].join('」「')}」があるのに、開いている未決（ISS）を指していない: ${definition.name}`);
  }

  // 4. AI の提案だけなのに合意。
  for (const definition of definitions) {
    if (!['REQ', 'BR', 'NF'].includes(definition.kind)) continue;
    if (definition.status === AGREED && isAiAdded(definition.source) && !(confirmedIn(markState, definition.id) && sourceCitesConfirmation(markState, definition))) {
      fail('ai-proposal-agreed', definition.document, definition.line, definition.id, `出どころが「${definition.source}」（AI の提案だけ。括弧の外に依頼・問いの ID が無い）なのに状態が合意`);
    }
  }

  // 5. 決める人の無い未決。承認の列のまとまり名。
  for (const issue of model.issues) {
    if (isOpenIssue(issue)) {
      const hasDeciderColumn = Object.hasOwn(issue.columns, '決める人');
      const decider = hasDeciderColumn ? issue.decider : issue.answerer.name;
      if (blank(decider)) fail('issue-without-decider', issue.document, issue.line, issue.id, hasDeciderColumn ? '決める人の列が空' : '決める人の列が無く、答える人も空');
    }
    if (issue.approval.scope === 'units') {
      for (const name of issue.approval.units) if (!unitNames.has(name)) fail('unknown-unit-in-approval', issue.document, issue.line, issue.id, `承認の列のまとまり「${name}」が、まとまりと順番の表に無い`);
    }
  }

  // 答える人（未決・例・非機能の行）。
  const respondents = [
    ...model.issues.map(row => ({ id: row.id, document: row.document, line: row.line, respondent: row.answerer })),
    ...model.examples.map(row => ({ id: row.id, document: row.document, line: row.line, respondent: row.answerer })),
    ...definitions.filter(definition => definition.kind === 'NF' && Object.hasOwn(definition.columns, '答える人'))
      .map(definition => ({ id: definition.id, document: definition.document, line: definition.line, respondent: parseRespondent(definition.columns['答える人']) })),
  ];
  for (const { id, document, line, respondent } of respondents) {
    if (respondent.name === null) fail('unknown-answerer', document, line, id, '答える人が空');
    else if (!answererNames.has(respondent.name)) fail('unknown-answerer', document, line, id, `答える人「${respondent.name}」が、答える人の表に無い`);
    for (const name of respondent.consult) if (!answererNames.has(name)) fail('unknown-answerer', document, line, id, `相談先「${name}」が、答える人の表に無い`);
  }

  // 6. 追跡。
  const critical = new Map();
  const isCritical = id => { if (!critical.has(id)) critical.set(id, requirementCriticality(model, id).critical); return critical.get(id); };
  const incomingOf = (id, kind, column) => (model.incoming[id] ?? []).filter(item => kindOf(item.id) === kind && (column === undefined || item.column === column));
  const referencesOf = (definition, kinds) => definition.references.filter(reference => kinds.includes(kindOf(reference.id)) && Object.hasOwn(model.definitions, reference.id));
  for (const definition of definitions) {
    if (definition.kind === 'REQ' && adopted(definition)) {
      if (tier === 2 && !isCritical(definition.id)) continue;
      if (isFunctionalRequirement(definition) && !incomingOf(definition.id, 'FN').length) {
        fail('requirement-without-function', definition.document, definition.line, definition.id, `機能の要求 ${definition.id} を指す機能（FN）が無い`);
      }
      if (!incomingOf(definition.id, 'AC', '要求').length) {
        const pending = acceptancePending(model, definition.id);
        if (pending) notice('acceptance-pending', definition.document, definition.line, definition.id, pendingDetail('要求', definition.id, pending));
        else fail('requirement-without-acceptance', definition.document, definition.line, definition.id, `要求 ${definition.id} を（要求: …）で指す受入条件が無い`);
      }
    }
    if (definition.kind === 'FN' && adopted(definition) && !referencesOf(definition, ['REQ']).length) {
      fail('function-without-requirement', definition.document, definition.line, definition.id, `機能 ${definition.id} が要求（REQ）を指していない`);
    }
    if (SCREEN_KINDS.includes(definition.kind) && adopted(definition) && !referencesOf(definition, ['FN']).length) {
      fail('screen-without-function', definition.document, definition.line, definition.id, `${definition.id} が機能（FN）を指していない`);
    }
    if (definition.kind === 'DATA' && adopted(definition)) {
      const marksOf = mark => (model.dataMatrix?.rows ?? []).filter(row => row.function !== null && (row.cells[definition.id] ?? []).includes(mark));
      // 「作」が 1 つでもあれば、置き場所の字によらず通す（前の版と同じ）。「作」が無い時だけ、既にあるデータの書き方を見る。
      if (!marksOf('作').length) {
        const place = existingDataPlace(definition.columns[EXISTING_DATA_PLACE_COLUMN]);
        const made = 'この製品で作るデータなら、置き場所を「既存」でない字に直して、作る機能の行に「作」を書く';
        if (!place.existing) {
          fail('data-without-function', definition.document, definition.line, definition.id, `どの機能もデータ ${definition.id} を作らない（機能とデータの対応の表に「作」が無い）`);
        } else if (place.name === null) {
          fail('data-without-function', definition.document, definition.line, definition.id, `データ ${definition.id} の置き場所が「既存」だけで、名前が無い（既にあるデータは「既存（名前）」と書く。例: ${EXISTING_DATA_PLACE_EXAMPLE}。「未確定」「設計で決める」などの仮置きの語や記号だけは名前に数えない。${made}）`);
        } else if (!marksOf('読').length && !marksOf('直').length) {
          fail('data-without-function', definition.document, definition.line, definition.id, `既存のデータ ${definition.id}（${place.name}）を読む機能が無い（機能とデータの対応の表で、使う機能の行に「読」か「直」を書く。${made}）`);
        }
      }
    }
    if (definition.kind === 'BR' && adopted(definition)) {
      if (tier === 2) {
        const requirements = referencesOf(definition, ['REQ']).map(reference => reference.id);
        if (requirements.length && !requirements.some(isCritical)) continue;
      }
      if (!incomingOf(definition.id, 'AC', '決まり').length) {
        const pending = acceptancePending(model, definition.id);
        if (pending) notice('acceptance-pending', definition.document, definition.line, definition.id, pendingDetail('業務の決まり', definition.id, pending));
        else fail('rule-without-acceptance', definition.document, definition.line, definition.id, `業務の決まり ${definition.id} を（決まり: …）で指す受入条件が無い`);
      }
    }
  }

  // 7. 作る前に決める重い未決が、画面からの答えの無いまま、承認の列が「止める（…）」として読めない。重さの理由のうち
  //    blocks-start は数えない（承認の列から来るので、「止めない」にすると重さが消えて検査をすり抜けるため）。
  //    まとまり名がまとまりに無い 止める（…）は unknown-unit-in-approval で失敗にするので、ここでは数えない。
  //    止める（まとまり名…）と読めても、止めるまとまり（まとまりに有る名だけ）が、未決が結ぶまとまりと 1 つも重ならない時は
  //    影響先を止めないので失敗にする（止める（全部）は重なると見る。未決がどのまとまりにも結ばない時は数えない）。
  for (const issue of model.issues) {
    if (!isOpenIssue(issue) || !decidedBeforeBuild(issue)) continue;
    const reasons = issueWeight(model, issue.id).reasons.filter(reason => reason !== 'blocks-start');
    if (!reasons.length || hasScreenAnswer(model, issue.id)) continue;
    const label = `作る前に決める重い未決（${reasons.join(', ')}。決める時: ${issue.when ?? '空'}）に画面からの答えが無いのに、`;
    if (approvalReadable(issue)) {
      if (issue.approval.scope !== 'units') continue;
      const stoppedUnits = issue.approval.units.filter(name => unitNames.has(name));
      const linkedUnits = issueUnits(model, issue.id);
      if (!stoppedUnits.length || !linkedUnits.length || stoppedUnits.some(name => linkedUnits.includes(name))) continue;
      fail('heavy-issue-not-stopping', issue.document, issue.line, issue.id,
        `${label}承認の列が止めるまとまり（${stoppedUnits.join('、')}）が、未決が結ぶまとまり（${linkedUnits.join('、')}）と重ならない`);
      continue;
    }
    const value = issue.approval.text === '' ? '（空）' : `「${issue.approval.text}」`;
    fail('heavy-issue-not-stopping', issue.document, issue.line, issue.id,
      `${label}承認の列が ${value} で、止める（まとまり名）か止める（全部）として読めない`);
  }

  // 8. 回答の記録の答えの反映（範囲は先頭のコメント）。漏れの 1 件ずつを、反映の案内（reflectGuide）が同じ所から作れるように控える。
  const unreflected = [];
  unreflectedByModel.set(model, unreflected);
  const answerSource = answer => (textOf(answer.columns?.[EXPORT_COLUMN]) ? `画面の答え ${textOf(answer.columns[EXPORT_COLUMN])} ${answer.id}` : null);
  const answerWords = answer => (screenAnswerText(answer) ?? chosenPart(answer.answer)).trim();
  // 答え直す前の答えは、写す物に数えない（最も後の答えだけ）。前の答えのままの行は、印のある組では失敗にする。
  const goneAnswers = supersededIn(model, imports.verified);
  if (hasHeavyProvenance(model)) {
    for (const row of staleAnswerRows(model, imports.verified)) {
      fail('answer-not-reflected', row.document, row.line, row.id, row.detail);
      unreflected.push({ kind: 'answer', question: row.question, file: row.document, row: row.id, table: null, column: row.column, text: row.text, source: row.source, todo: row.detail });
    }
  }
  for (const answer of model.answers) {
    if (goneAnswers.has(answer)) continue;
    if (blank(answer.answer) || /^AI/.test(answer.answeredBy ?? '') || UNDECIDED_ANSWER.test(answer.answer)) continue;
    // 後で決める重い未決への印（「決めてよい」の ○ × ？）は問いの答えでない（反映は下の 8-3 で見る）。
    if (isImportedMarkRow(answer) && kindOf(answer.id) === 'ISS') continue;
    const issueIds = [...new Set([...answer.issues, ...(kindOf(answer.id) === 'ISS' ? [answer.id] : [])])].sort(compareIds);
    // 場所は直す側の行（未決・例の行）を指し、答えの行は文に添える（文書と行を組にする）。
    const answerAt = `（回答の記録 ${answer.document} の ${answer.line} 行目の答え）`;
    for (const issueId of issueIds) {
      const issue = issueById.get(issueId);
      if (issue && isOpenIssue(issue)) {
        fail('answer-not-reflected', issue.document, issue.line, answer.id, `${answer.id} の決まった答え${answerAt}があるのに、未決 ${issueId} が開いたまま（状態: ${issue.status ?? '—'}）`);
        // 直して書いた答え（候補の記号の無い答え）で、重い観点の問いでない未決: 書いた文の 1 文を、そのまま決まりの行にできる（出どころの印を ruleSource に出す）。
        const exportMark = textOf(answer.columns?.[EXPORT_COLUMN]);
        const ruleSource = issueId === answer.id && exportMark !== null && blank(answer.columns?.[ANSWER_LABEL_COLUMN]) && intakeTitleAspect(issue.title) === null ? `画面の言葉 ${exportMark} ${answer.id} の答え` : null;
        unreflected.push({ kind: 'answer', question: answer.id, file: issue.document, row: issueId, table: null, column: '状態', text: `決定（${answerWords(answer)}）`, source: answerSource(answer), ...(ruleSource ? { ruleSource } : {}),
          todo: `未決 ${issueId} を閉じる（状態をこの文にする。括弧の中は人の答えのまま 1 字も変えない）。この答えで決まった行があれば、その行の文か値に答えをそのまま入れ、その行の出どころに「${answerSource(answer) ?? '画面の答え'}」と書く${ruleSource ? `。書いた文の 1 文を業務の決まり・要求・軽い非機能の行にするなら、その 1 文を 1 字も変えずに行の文に入れ、出どころを「${ruleSource}」にする（書いた人がその行に印を付けられる人の時、その人の ○ と数える。行は、書いた人が主に読むまとまりの文書に置く。ほかの所に置くと、その所を読む人に ○ を聞く事になる。もう一度の ○ は聞かない。文が 2 つ以上ある答えでは、全部の文をそれぞれ行にした時だけ数える。1 つにまとめる時は、答えの全文を 1 字も変えずに行の文にし、出どころを「${answerSource(answer)}」にする）` : ''}` });
      }
    }
    const exampleIds = new Set(kindOf(answer.id) === 'EX' ? [answer.id] : []);
    for (const [column, value] of Object.entries(answer.columns)) {
      if (column === 'ID') continue;
      for (const reference of parseRelationCell(value, ['EX'])) exampleIds.add(reference.id);
    }
    for (const exampleId of [...exampleIds].sort(compareIds)) {
      const example = model.examples.find(row => row.id === exampleId);
      if (example && !example.answer.answered) {
        fail('answer-not-reflected', example.document, example.line, answer.id, `${answer.id} の決まった答え${answerAt}があるのに、例 ${exampleId} の人の答えが空のまま`);
        unreflected.push({ kind: 'answer', question: answer.id, file: example.document, row: exampleId, table: null, column: '人の答え', text: answerWords(answer), source: answerSource(answer),
          todo: `例 ${exampleId} の「人の答え」に、この文を 1 字も変えずに入れる` });
      }
    }
  }
  // 8-3. 画面から取り込んだ前提の印（答えた人ごとの最新の印。screenMarkState）。
  for (const [id, row] of markState) {
    const definition = model.definitions[id];
    if (!definition) continue; // 定義の無い ID は undefined-reference で失敗にする。
    const marks = row.people.filter(entry => entry.via === 'mark');
    if (!marks.length) continue;
    const where = entry => `回答の記録 ${entry.document} の ${entry.line} 行目の${entry.person ?? '—'}の印 ${entry.mark}（書き出し ${entry.exportSha}）`;
    // 後で決める重い未決の「決めてよい」の印。○ は合意を求めない（未決は合意の行でない）。
    // × ？ は、決める時を作る前に直す（直すと文が変わり、前の印は今の文に合わない）か、未決を閉じるまで反映が要る。
    if (definition.kind === 'ISS') {
      const issue = issueById.get(id);
      for (const mark of marks) {
        if (mark.mark === '○' || !mark.current || !issue || !isOpenIssue(issue) || decidedBeforeBuild(issue)) continue;
        unreflected.push({ kind: 'mark', question: id, file: issue.document, row: id, table: null, column: '決める時', text: '作る前', source: `画面の印 ${mark.exportSha}`,
          todo: `${mark.person ?? '答えた人'} が「${issue.when ?? '—'}に決めてよい」に${mark.mark === '×' ? '違う' : '分からない'}と印を付けた。${id} の決める時を「作る前」に直し、承認の列を止めるにする（か、決まった答えで未決を閉じる）` });
        fail('answer-not-reflected', issue.document, issue.line, id, `${where(mark)}（「${issue.when ?? '—'}に決めてよい」に${mark.mark === '×' ? '違う' : '分からない'}）があるのに、${id} の決める時が作る前に直っていない（決める時: ${issue.when ?? '—'}）`);
      }
      continue;
    }
    // 合意を求めるのは、行を確かめた時（今の文に合う ○ があり、今の文に合う × ？ が解けている）だけ。
    if (row.confirmed && definition.status !== AGREED) {
      const first = marks.find(entry => entry.current && entry.mark === '○') ?? row.people.find(entry => entry.current && entry.mark === '○');
      fail('answer-not-reflected', definition.document, definition.line, id, `${where(first)}があるのに、${id} の状態が合意でない（状態: ${definition.status ?? '—'}）`);
      unreflected.push({ kind: 'mark', question: id, file: definition.document, row: id, table: null, column: '状態', text: AGREED, source: `画面の印 ${first.exportSha}`,
        todo: `${first.person ?? '答えた人'} が ○ を付けた。${id} の状態を「${AGREED}」にし、出どころにこの印を足す（行の文は変えない）` });
    }
    // ？ で名指しされた人の画面にこの行が出て、その人の印を待っている間は、未決を立てる案内も失敗も出さない（同じ事を行と未決で 2 回聞かない）。
    // その間は、承認の止め（approvalBlockers の waitingMarks）が止める。
    const passes = markPasses(row.people), waits = ['REQ', 'BR', 'NF'].includes(definition.kind) && adopted(definition);
    for (const mark of marks) {
      if (mark.mark === '○' || mark.resolved) continue;
      if (waits && passes.waiting(mark.person)) { notice(MARK_WAIT_NOTICE_CODE, definition.document, definition.line, id, `${mark.person ?? '答えた人'} が ？ を付けて ${passes.to(mark.person)} に聞くように書いた。${passes.to(mark.person)} の回答の画面にこの行を出して、印を待っている（未決は立てなくてよい。印が付くまで承認できない）`); continue; }
      // × と ？ を受けた開いた未決は、その書き出しの印（画面の印 <12 桁>）を行のどこかに持つ物だけを数える
      // （取り込みの前から結んでいた未決では、印を正本に反映したことにならない）。
      const marked = requirementIssues(model, id).filter(issue => isOpenIssue(issue) && issueHasScreenMark(issue, mark.exportSha));
      if (marked.length) continue;
      // × の「文を直す」道: 行の文を直し（指紋のある印は今の文に合わない）、出どころにその書き出しの印を書き、状態が合意でない。
      const rewritten = (!mark.fingerprinted || !mark.current) && screenMarkReferences(definition.source).includes(mark.exportSha) && definition.status !== AGREED;
      if ((mark.mark === '×' && !CLOSED_ROW.test(definition.status ?? '') && !rewritten) || mark.mark === '？') {
        unreflected.push({ kind: 'mark', question: id, file: null, row: null, table: '未決の一覧', column: '影響', text: `画面の印 ${mark.exportSha}`, source: `画面の印 ${mark.exportSha}`,
          todo: mark.mark === '×' ? `${mark.person ?? '答えた人'} が × を付けた。${id} を不採用・取り下げにするか、文を直して出どころにこの印を書くか、${id} に結ぶ未決を立てて、その行にこの印を書く`
            : `${mark.person ?? '答えた人'} が ？ を付けた。${id} に結ぶ未決を立てて（か、前からある未決に）、その行にこの印を書く` });
      }
      if (mark.mark === '×' && !CLOSED_ROW.test(definition.status ?? '') && !rewritten) {
        fail('answer-not-reflected', definition.document, definition.line, id, `${where(mark)}があるのに、${id} が不採用・取り下げでなく、${id} に結ぶ開いた未決で「画面の印 ${mark.exportSha}」を持つ物も、文を直して出どころに「画面の印 ${mark.exportSha}」を書いた合意でない行でもない（状態: ${definition.status ?? '—'}）`);
      } else if (mark.mark === '？') {
        fail('answer-not-reflected', definition.document, definition.line, id, `${where(mark)}があるのに、${id} に結び「画面の印 ${mark.exportSha}」を持つ開いた未決が無い（閉じた未決なら、答える人の画面の決まった答えが要る）`);
      }
    }
  }

  // 値が空で、閉じた未決だけを指す重い観点の行は、知らせにとどめる（これからの承認は止める。前に承認した組の点検を新しく失敗にしない）。
  for (const row of answeredValueMissingRows(model, imports.verified)) notice(ANSWERED_VALUE_NOTICE_CODE, row.document, row.line, row.id, row.detail);

  // 9. 雛形の残り・非機能の観点（templateGaps。承認の止めと同じ物）。答える人の無い未決は 5 の unknown-answerer が失敗にする。
  const gaps = templateGaps(model);
  for (const row of gaps.templateRows) fail('template-row-left', row.document, row.line, row.id, row.detail);
  for (const row of gaps.uncoveredAspects) fail('non-functional-aspect-uncovered', row.document, row.line, null, row.detail);
  for (const row of gaps.heavyAspectProvisional) fail('heavy-aspect-provisional', row.document, row.line, row.id, row.detail);

  // 知らせ。
  for (const definition of definitions) {
    if (!['REQ', 'BR', 'NF'].includes(definition.kind) || !adopted(definition) || definition.status === AGREED || !isAiAdded(definition.source)) continue;
    if (!rowWeight(model, definition.id).heavy) notice('unconfirmed-light-assumption', definition.document, definition.line, definition.id, `AI が足した軽い行で、人の印が無い（状態: ${definition.status ?? '—'}）`);
  }
  for (const example of model.examples) {
    if (example.answer.answered || !isAiAdded(example.columns[SOURCE_COLUMN])) continue;
    if (!rowWeight(model, example.id).heavy) notice('unconfirmed-light-assumption', example.document, example.line, example.id, 'AI が足した軽い例で、人の答えが無い');
  }
  for (const issue of model.issues) {
    if (isOpenIssue(issue) && issue.when === '試作を見て') notice('issue-after-prototype', issue.document, issue.line, issue.id, `決める時が「試作を見て」: ${issue.title}`);
    if (isOpenIssue(issue) && approvalUnreadable(issue)) {
      const units = issueUnits(model, issue.id);
      notice('approval-unreadable', issue.document, issue.line, issue.id,
        `承認の列が${issue.approval.text === '' ? '空' : `「${issue.approval.text}」`}で、止める（まとまり名）・止める（全部）・止めない のどれとしても読めない。直すまで、${units.length ? `まとまり（${units.join('、')}）` : 'すべてのまとまり'}の承認の 1 枚は承認できない`);
    }
  }
  // 要求の文書の属する先（まとまり）が無い・まとまりに無い名前は失敗にする（受入条件の読み手と同じ規則で「属する」を決めるため）。
  for (const warning of model.warnings) {
    if (UNIT_WARNINGS.includes(warning.code)) fail('requirement-unit-invalid', warning.document, null, null, `${warning.code}: ${warning.missing}（要求の文書の まとまり の欄を、まとまりの文書の題と同じにする）`);
    // 目的と範囲の文書が 2 つ以上ある時は失敗にする（どちらを読んでいるかが人にも AI にも分からなくなるため）。
    else if (warning.code === PRODUCT_DUPLICATE_CODE) fail(PRODUCT_DUPLICATE_CODE, warning.document, null, null, warning.missing);
    // 画面の移り変わりの表が無い知らせには、次の手（表の足し方）を付ける。
    else notice('model-warning', warning.document, null, null, `${warning.code}: ${warning.missing}${warning.code === SCREEN_TRANSITIONS_CODE ? `。次の手: ${SCREEN_TRANSITIONS_STEP}` : ''}`);
  }
  // 表はあるのに使える行が 0 で、画面の行がある時も、同じ知らせを出す（AI が行だけ消した時に黙らない）。画面の行が無ければ出さない。
  const flow = screenFlowState(model);
  if (flow.screens.length && !flow.transitions && !model.warnings.some(warning => warning.code === SCREEN_TRANSITIONS_CODE)) {
    notice('model-warning', flow.screens[0].document, null, null,
      `${SCREEN_TRANSITIONS_CODE}: 画面の移り変わりの表に行が無い（画面 ${flow.screens.length} 件）。次の手: ${SCREEN_TRANSITIONS_STEP}`);
  }
  // 移り変わりの行の画面が、画面の表の ID でも「（はじめ）」でもない（図では別の画面として描かれる）。
  // 元か先の片方だけが空欄の印の行（open）は、箱にならず、行の数にも数えないので、そう言い分ける。
  for (const row of flow.unknown) {
    notice('model-warning', row.document, row.line, null,
      `screen-transition-unknown-screen: 画面の移り変わりの行の画面が、画面の表の ID でも「（はじめ）」でもない（${row.words.join('、')}）。${row.open
        ? '片方が空欄の印の行は、移り変わりの行に数えず、図では箱にせずに一覧の終わりに出る。元の画面と行き先の画面を、画面の ID か「（はじめ）」で書く'
        : '図では別の画面として描かれる。入口は「（はじめ）」、画面は ID で書く'}`);
  }
  // 要求 → 機能の結び付きが、要求の文書の 機能 の欄と 21 の機能の行の 要求 の列（旧い組）の両方にあって、機能の組が違う。
  for (const [id, link] of Object.entries(model.functionLinks ?? {}).sort((a, b) => compareIds(a[0], b[0]))) {
    if (!link.document.length || !link.table.length) continue;
    if (link.document.join('\u0000') === link.table.join('\u0000')) continue;
    fail('requirement-function-mismatch', link.documentPath, link.line, id,
      `要求 ${id} の機能が、要求の文書の 機能 の欄（${link.document.join('、')}）と 21 の機能の行の 要求 の列（${link.table.join('、')}）で違う。どちらかに揃える（21 の列を外して要求の文書だけにしてもよい）`);
  }

  errors.sort(compareEntries(CHECK_ERROR_CODES));
  notices.sort(compareEntries([...CHECK_NOTICE_CODES, ANSWERED_VALUE_NOTICE_CODE, MARK_WAIT_NOTICE_CODE]));
  return { errors, notices };
}

// ---- 画面からの取り込みの節の照合 ----

/** 節の sha256（改行を LF にそろえ、末尾の空行を除き、最後に改行を 1 つ付けた文字列）。 */
export const sectionSha256 = text => createHash('sha256').update(`${String(text).replace(/\r\n?/g, '\n').replace(/\n+$/, '')}\n`, 'utf8').digest('hex');

/**
 * 文書の中の、画面からの取り込みの節（## 画面からの取り込み… の見出しから、次の # か ## の見出しの前まで。囲みの中の見出しは数えない）。
 * @returns {{ heading: string, start: number, end: number, text: string, sha256: string }[]}  start・end は行番号（両端を含む。1 から）。
 */
export function answerImportSections(text) {
  const { lines } = markdownLines(text);
  const sections = [];
  let current = null;
  const close = () => {
    if (!current) return;
    while (current.lines.length > 1 && current.lines[current.lines.length - 1].trim() === '') current.lines.pop();
    const body = current.lines.join('\n');
    sections.push({ heading: current.heading, start: current.start, end: current.start + current.lines.length - 1, text: `${body}\n`, sha256: sectionSha256(body) });
    current = null;
  };
  for (const line of lines) {
    if (line.frontMatter) continue;
    if (!line.fence && line.heading && line.heading.depth <= 2) {
      close();
      if (line.heading.depth === 2 && line.heading.title.startsWith(ANSWER_IMPORT_HEADING)) current = { heading: line.heading.title, start: line.number, lines: [] };
    }
    if (current) current.lines.push(line.text);
  }
  close();
  return sections;
}

/**
 * 取り込みの記録を読む（文字列 → { sections }）。形が違えば Error。
 * @returns {{ schemaVersion: 1, sections: { document: string, heading: string, exportSha: string, version: string, answerer: string, route: string, sectionSha256: string }[] }}
 */
export function parseAnswerImportRecord(text) {
  const record = JSON.parse(text);
  const string = value => typeof value === 'string' && value.length > 0;
  if (!record || typeof record !== 'object' || Array.isArray(record) || record.schemaVersion !== ANSWER_IMPORT_RECORD_SCHEMA_VERSION || !Array.isArray(record.sections)) {
    throw new Error(`取り込みの記録の形が違う（schemaVersion ${ANSWER_IMPORT_RECORD_SCHEMA_VERSION} と sections の配列が要る）`);
  }
  for (const section of record.sections) {
    if (!section || typeof section !== 'object' || !['document', 'heading', 'exportSha', 'version', 'answerer', 'route', 'sectionSha256'].every(key => string(section[key]))
      || !/^[0-9a-f]{64}$/.test(section.sectionSha256)) throw new Error('取り込みの記録の節の形が違う（document・heading・exportSha・version・answerer・route・sectionSha256）');
  }
  // 骨子の合意の記録（任意。展開が、骨子の 1 枚で人が選んだ答えで観点の行を埋めた時に足す）。
  if (record.briefAgreements !== undefined) {
    if (!Array.isArray(record.briefAgreements) || record.briefAgreements.some(entry => !entry || typeof entry !== 'object' || !BRIEF_AGREEMENT_KEYS.every(key => string(entry[key]))
      || !/^[0-9a-f]{64}$/.test(entry.briefVersion))) throw new Error(`取り込みの記録の骨子の合意の記録（briefAgreements）の形が違う（${BRIEF_AGREEMENT_KEYS.join('・')}）`);
  }
  return record;
}

// 骨子の合意の記録の 1 件の欄（id: 観点の行の ID、aspect: 観点、value: 人が選んだ答え、intake: 依頼、concern: 骨子の 1 枚の項目、
// briefVersion: 骨子の合意の版、receipt: 受領証の場所）。
const BRIEF_AGREEMENT_KEYS = Object.freeze(['id', 'aspect', 'value', 'intake', 'concern', 'briefVersion', 'receipt']);
// モデルごとの、骨子の合意の記録と合った観点の行の ID（checkAnswerImports が置く。置かれていないモデルでは、合った行は 0 件として扱う）。
const briefAgreedRows = new WeakMap();
// 照合の通った画面の答えの文が、そのまま行（行の文か値）に入っていて、答える人の ○ と数えた非機能の行（checkAnswerImports が集める）。
// templateGaps が、重い観点の行の値を「AI の仮の答え」と数えないのに使う（答える人の答えそのもの）。
const answeredValueRows = new WeakMap();
const answeredValueRowSet = (model, verified) => new Set(Object.values(model.definitions)
  .filter(definition => definition.kind === 'NF' && (screenAnswerRows(model, definition, verified).some(row => row.counts) || screenSentenceRows(model, definition, verified).some(row => row.counts))).map(definition => definition.id));
const answeredValueRowIds = model => answeredValueRows.get(model) ?? new Set();
/** 出どころが、骨子の 1 枚で人が選んだ答え（展開が入れた行）だと言っているか。言っているだけで、ここでは確かめない。 */
export const claimsBriefChoice = source => String(source ?? '').includes(BRIEF_CHOICE_SOURCE_MARK);
/**
 * 骨子の合意の記録の 1 件が、今の正本の行と合うか（純粋な関数）。合うのは、その ID の非機能の行があり、観点・値が記録と同じで、
 * 出どころが骨子の合意の形で、記録の版（先頭 16 字）を持つ時だけ。受領証そのものは読まない（依頼の承認 intake approve が、記録と
 * 受領証・版・選んだ答えを照らす）。
 */
export function briefAgreementMatches(model, entry) {
  const definition = model.definitions[entry.id];
  if (!definition || definition.kind !== 'NF') return false;
  const column = name => String(definition.columns?.[name] ?? '').trim();
  return column('観点') === entry.aspect && column('値') === entry.value && claimsBriefChoice(definition.source)
    && String(definition.source).includes(`版 ${entry.briefVersion.slice(0, 16)}`);
}
// 道具が最初に展開した組の印（取り込みの記録を読む口が、依頼の記録の印を写して渡す heavyProvenance）のあるモデル。checkAnswerImports が置く。
const heavyProvenanceModels = new WeakSet();
/** 重い観点の行の出どころを照らす組か（印の無い組は、今までの数え方）。checkAnswerImports を先に呼んでいなければ偽。 */
export const hasHeavyProvenance = model => heavyProvenanceModels.has(model);

// ---- 新しく聞く人（印のある組だけ） ----
// 展開が依頼の記録に書いた、知っている答える人の名前（取り込みの記録を読む口が写して渡す knownAnswerers）。checkAnswerImports が置く。
const knownAnswererNames = new WeakMap();
const NEW_ANSWERER_TITLE = /^「(.+?)」に聞いてよいですか/;
const NEW_ANSWERER_YES = '聞いてよい';
const NEW_ANSWERER_NO = '別の人に聞く（誰に聞くかを下に書く）';
const ISSUE_ID_COLUMN = '未決ID';
const ISSUE_COLUMNS = ['決めること', ISSUE_ID_COLUMN, '承認', '戻せるか', '答える人', '決める時', '困ること', '候補', '決める人', '仮の答え（おすすめ）と理由', 'いつまでに', '影響', '状態'];
// 問いの文が聞いている人の名前（答える人の名前と同じ読み方）。画面に出した文には、終わりの印が無い。
const askedName = text => {
  const match = NEW_ANSWERER_TITLE.exec(String(text ?? '').trim());
  return match ? parseRespondent(match[1]).name : null;
};
/** 新しく聞く人の未決の行が聞いている人の名前。その形の題でなければ null。 */
export function newAnswererAsked(issue) {
  const title = String(issue?.title ?? '').trim();
  return title.endsWith(NEW_ANSWERER_MARK) ? askedName(title) : null;
}
// 選んだ候補の文（「A: 聞いてよい」の記号を外した物）。候補と同じ文の時だけ、その候補を選んだ答えと数える（直して書いた文は数えない）。
const pickedCandidate = answer => String(answer ?? '').trim().replace(/^[A-Z][:：]\s*/, '');
// 照合の通った書き出しの「ほかの人に聞く」に書かれた名前と、書いた人（古い順）。
function askedNames(model, verified) {
  return model.answers.filter(answer => insideSections(answer, verified) && !isImportedMarkRow(answer)).sort(placeOrder).flatMap(answer => {
    const match = ASK_ANSWER.exec(chosenPart(answer.answer).trim());
    const name = match && match[1].trim() !== '—' ? parseRespondent(match[1]).name : null;
    return name ? [{ name, by: String(answer.answeredBy ?? '').trim() }] : [];
  });
}
// 依頼した人が知っている名前: 依頼した人・展開が書いた名前・依頼した人自身が、照合の通った書き出しの「ほかの人に聞く」に書いた名前。
function knownAnswerers(model, verified) {
  const requester = requesterOf(model);
  const own = askedNames(model, verified).filter(entry => entry.by === requester?.name).map(entry => entry.name);
  // 依頼した人が、新しく聞く人の問いの「別の人に聞く」に自分で書いた名前も、知っている名前（もう一度「聞いてよいか」は聞かない）。
  const redirected = model.issues.flatMap(row => { const asked = newAnswererAsked(row); const redirect = asked ? answererRedirect(model, verified, row, asked) : null; return redirect?.name ? [redirect.name] : []; });
  return new Set([...(requester ? [requester.name] : []), ...(knownAnswererNames.get(model) ?? []), ...own, ...redirected]);
}
const newAnswererOrigin = (model, verified, name) => {
  const asked = askedNames(model, verified).find(entry => entry.name === name && entry.by);
  return asked ? `${asked.by}が「ほかの人に聞く」に書いた名前` : '答える人の表に足された名前';
};
/** 新しく聞く人の未決の行（未決の一覧に、1 行そのまま貼れる形）。skip は、同じ点検で先に示した行の数（ID をずらす）。 */
export function newAnswererRow(model, name, origin, skip = 0) {
  const requester = requesterOf(model)?.name ?? REQUESTER_NAME;
  const header = (model.tables ?? []).find(table => table.header.includes(ISSUE_ID_COLUMN))?.header ?? ISSUE_COLUMNS;
  const numbers = model.issues.map(issue => Number(/^ISS-(\d+)$/.exec(issue.id)?.[1] ?? 0));
  const id = `ISS-${String(Math.max(0, ...numbers) + 1 + skip).padStart(2, '0')}`;
  const cell = column => {
    if (column === '決めること') return `「${name}」に聞いてよいですか（${origin}）${NEW_ANSWERER_MARK}`;
    if (column === ISSUE_ID_COLUMN) return id;
    if (column === '承認') return '止める（全部）';
    if (column === '戻せるか') return '戻せる';
    if (column === '答える人' || column === '決める人') return requester;
    if (column === '決める時') return '作る前';
    if (column === '困ること') return '聞いてよいか分からない人に要件を見せて答えてもらうと、頼んだ人の知らない所で決まった事になる';
    if (column === '候補') return `A: ${NEW_ANSWERER_YES} B: ${NEW_ANSWERER_NO}`;
    if (column.startsWith('仮の答え')) return 'おすすめは置かない';
    if (column === 'いつまでに') return '承認の前';
    if (column === '状態') return '未決';
    return '—';
  };
  return `| ${header.map(cell).join(' | ')} |`;
}
// 依頼した人の、照合の通った画面の、その未決への最も新しい答え（無ければ null）。答えた時の画面の問いが同じ人を聞いていた物だけ
// （別の人を聞いた行の題の名前だけを書き換えて、前の答えを使い回せないように）。
function requesterAnswer(model, verified, id, name) {
  const requester = requesterOf(model)?.name;
  const list = model.answers.filter(answer => answer.id === id && askedName(answer.question) === name && insideSections(answer, verified) && !isImportedMarkRow(answer) && String(answer.answeredBy ?? '').trim() === requester).sort(placeOrder);
  return list.length ? chosenPart(list[list.length - 1].answer) : null;
}
// 依頼した人の、その未決への最も新しい答えの全文（補足を含む。無ければ null）。
function requesterFullAnswer(model, verified, id, name) {
  const requester = requesterOf(model)?.name;
  const list = model.answers.filter(answer => answer.id === id && askedName(answer.question) === name && insideSections(answer, verified) && !isImportedMarkRow(answer) && String(answer.answeredBy ?? '').trim() === requester).sort(placeOrder);
  return list.length ? String(list[list.length - 1].answer ?? '') : null;
}
// 名前が 2 人以上に読める文（読点・カンマと、敬称か漢字の後ろの「と」でつないだ物。「さとうさん」のような名前の中の「と」は数えない）。
const MANY_NAMES = /[、,，]|(?:さん|様|氏)と.|\p{Script=Han}と[\p{Script=Han}\p{Script=Katakana}]/u;
/**
 * 新しく聞く人の問い（row。聞いている人は name）に、依頼した人が「別の人に聞く（誰に聞くかを下に書く）」と答えた時の、書いた名前。
 * 候補の文は 1 字違わず照らす。補足が空なら problem: 'empty'（答えた事に数えない）、2 人以上に読めるなら problem: 'many'（結ばない）。
 * その候補を選んだ答えでなければ null。
 * @returns {{ name: string }|{ problem: 'empty'|'many', note: string }|null}
 */
function answererRedirect(model, verified, row, name) {
  const full = requesterFullAnswer(model, verified, row.id, name);
  if (full === null || pickedCandidate(chosenPart(full)) !== NEW_ANSWERER_NO) return null;
  const at = full.indexOf(ANSWER_NOTE);
  const note = at < 0 ? '' : full.slice(at + ANSWER_NOTE.length).trim();
  if (!note || note === '—') return { problem: 'empty', note: '' };
  if (MANY_NAMES.test(note)) return { problem: 'many', note };
  return { name: parseRespondent(note).name ?? note };
}
/**
 * 答える人の表の、依頼した人の知らない名前のうち、聞いてよいかの未決が足りない物（印のある組だけ。checkAnswerImports を先に呼ぶ）。
 * 行が開いている間は、その未決が承認を止める（ふつうの未決と同じ）。行を閉じてよいのは、依頼した人の画面の答え「聞いてよい」がある時だけ。
 * @returns {{ name: string, reason: 'missing'|'answerer'|'approval'|'closed'|'refused', issue: string|null, row: string|null, line: number|null, detail: string }[]}
 */
export function newAnswererGaps(model, verified = []) {
  if (!hasHeavyProvenance(model)) return [];
  const requester = requesterOf(model);
  if (!requester) return [];
  const known = knownAnswerers(model, verified);
  const gaps = [];
  let shown = 0;
  for (const answerer of model.answerers) {
    const name = answerer.name;
    if (known.has(name)) continue;
    const issue = model.issues.find(row => newAnswererAsked(row) === name) ?? null;
    const gap = (reason, detail, row = null) => gaps.push({ name, reason, issue: issue?.id ?? null, row, line: answerer.line ?? null, detail });
    if (!issue) {
      const row = newAnswererRow(model, name, newAnswererOrigin(model, verified, name), shown);
      shown += 1;
      gap('missing', `答える人の表の「${name}」は、${requester.name}が選んだ人でも、「ほかの人に聞く」に自分で書いた人でもない。この人に聞いてよいかを${requester.name}に聞く未決の行が要る。未決の一覧に、次の 1 行をそのまま足す:\n${row}`, row);
      continue;
    }
    if (issue.answerer?.name !== requester.name) { gap('answerer', `${issue.id}（「${name}」に聞いてよいか）の答える人が「${issue.answerer?.name ?? '—'}」。この問いに答えるのは${requester.name}`); continue; }
    if (issue.approval?.stops !== true) { gap('approval', `${issue.id}（「${name}」に聞いてよいか）の承認が「止める」でない。この問いは、答えが付くまで承認を止める`); continue; }
    if (isOpenIssue(issue)) continue;
    const answer = requesterAnswer(model, verified, issue.id, name);
    const redirect = answererRedirect(model, verified, issue, name);
    if (redirect?.problem) gap('closed', redirect.problem === 'empty'
      ? `${issue.id}（「${name}」に聞いてよいか）で${requester.name}が「別の人に聞く」を選んだが、誰に聞くかが書かれていない（答えた事に数えない）。状態を「未決」に戻し、回答の画面で${requester.name}にもう一度答えてもらう`
      : `${issue.id}（「${name}」に聞いてよいか）で${requester.name}が書いた「${redirect.note}」は、名前が 2 人以上に読める。状態を「未決」に戻し、回答の画面で${requester.name}にもう一度答えてもらう（1 人だけ書いてください）`);
    else if (answer === null) gap('closed', `${issue.id}（「${name}」に聞いてよいか）が、${requester.name}の画面の答えが無いまま閉じてある。状態を「未決」に戻し、回答の画面で${requester.name}に答えてもらう`);
    else if (pickedCandidate(answer) !== NEW_ANSWERER_YES) gap('refused', `${issue.id} で${requester.name}が「${answer.trim()}」と答えたのに、答える人の表に「${name}」が残っている。${name}を答える人にしている行を${requester.name}に戻し、表から${name}の行を外す`);
  }
  return gaps;
}
// 依頼した人が「聞いてよい」と答えるまで、回答の画面を作らない人（点検では知らせ。行き詰まりでなく、待ち）。
export const NEW_ANSWERER_WAIT_NOTICE_CODE = 'new-answerer-waiting';
/**
 * 印のある組で、依頼した人の知らない名前のうち、依頼した人の画面の答え「聞いてよい」がまだ無い人の名前（checkAnswerImports を先に呼ぶ）。
 * この人には、回答の画面を作らず、この人の書き出しも答えに数えない（「別の人に聞く」と答えた時も同じ）。
 * @returns {string[]}
 */
export function waitingAnswerers(model, verified = []) {
  if (!hasHeavyProvenance(model)) return [];
  const requester = requesterOf(model);
  if (!requester) return [];
  const known = knownAnswerers(model, verified);
  return model.answerers.map(answerer => answerer.name).filter(name => {
    if (known.has(name)) return false;
    const issue = model.issues.find(row => newAnswererAsked(row) === name);
    const answer = issue ? requesterAnswer(model, verified, issue.id, name) : null;
    return answer === null || pickedCandidate(answer) !== NEW_ANSWERER_YES;
  });
}
/** 待っている人の知らせの文（一覧と AI への案内に同じ文を出す）。 */
export const waitingAnswererLine = (model, name) => `「${name}」の画面は、${requesterOf(model)?.name ?? '依頼した人'}が「聞いてよい」と答えた後に作ります`;
/**
 * 印のある組で、担当の人の ○ がまだ要る重い観点の行（非機能。値のある物も「該当なし」の物も。値が空の行は未決の側で聞く）。
 * 出どころの列の字は見ない。外すのは、骨子の合意の記録と合う行・答える人の画面の答えの文をそのまま値に入れた行と、担当の人
 * （rowAudience）の、今の文に合う ○（印か、本人の答え・本人の 1 文で数えた物）があり、解けていない × ？ の無い行だけ。
 * AI が足した行（出どころが人の言葉でない行）は、今までの決まり（印の無い重い前提）が見るので入れない。
 */
export function unprovenHeavyRows(model, markState) {
  if (!hasHeavyProvenance(model)) return [];
  const brief = briefAgreedRowIds(model), answered = answeredValueRowIds(model);
  return Object.values(model.definitions).filter(definition => {
    if (definition.kind !== 'NF' || !adopted(definition) || isAiAdded(definition.source)) return false;
    if (!HEAVY_NON_FUNCTIONAL_ASPECTS.includes(textOf(definition.columns?.['観点']) ?? '') || blank(definition.columns?.['値'])) return false;
    if (brief.has(definition.id) || answered.has(definition.id)) return false;
    const audience = rowAudience(model, definition);
    const state = markState.get(definition.id);
    return !(state?.confirmed === true && state.people.some(entry => entry.mark === '○' && entry.current && (entry.via === 'answer' || entry.fingerprinted) && audience.includes(entry.person)));
  });
}
/** このモデルで、骨子の合意の記録と合った観点の行の ID（checkAnswerImports を先に呼んでいなければ空）。 */
export const briefAgreedRowIds = model => briefAgreedRows.get(model) ?? new Set();

/**
 * 回答の記録の、画面からの取り込みの節を、取り込みの記録と照らし合わせる（純粋な関数。正本の組の点検が呼ぶ）。
 * 印を付けた行の文の指紋は節の表の列にあるので、節の sha256 の照合が指紋も守る（指紋だけを消す・書き換えると answer-import-changed）。
 * 守り方の限界: 節と取り込みの記録を両方とも書き換えると見つからない（先頭のコメント）。
 * @param {{ files: { path: string, text: string }[], model: object, recordText: string|null }} input
 *   recordText は取り込みの記録（取り込みの記録.json）の中身。無ければ null（取り込みが 1 度も無い）。
 * @returns {{ errors: Entry[], verified: { document: string, start: number, end: number }[], sections: { document: string, start: number, end: number }[] }}
 *   verified は照合の通った節、sections は取り込みの記録にあり回答の記録に見つかった節の全部（照合の通らない物も）。
 */
export function checkAnswerImports({ files, model, recordText = null } = {}) {
  if (!Array.isArray(files) || !model?.answers) throw new TypeError('checkAnswerImports には files と model を渡します。');
  const errors = [];
  const fail = (code, document, line, id, detail) => errors.push({ code, document, line, id, detail });
  const recordPath = ANSWER_IMPORT_RECORD_NAME;
  let record = { sections: [] };
  if (recordText !== null) {
    try { record = parseAnswerImportRecord(recordText); }
    catch (error) { fail('answer-import-changed', recordPath, null, null, `取り込みの記録が読めない: ${error.message}`); record = { sections: [] }; }
  }
  if (record.heavyProvenance === true) heavyProvenanceModels.add(model);
  // 印が片方にしか無い時は、印のある組として点検を続け、失敗にする（片方を消しても、印の無い組には戻らない）。
  for (const entry of Array.isArray(record.provenanceMismatch) ? record.provenanceMismatch : []) {
    const id = String(entry?.intake ?? '—');
    fail(PROVENANCE_MARK_ERROR_CODE, recordPath, null, null, entry?.missing === 'both'
      ? `依頼 ${id} は、道具が展開した組（骨子の合意の受領証に「誰に確かめるか」があり、展開が「全体に関わること」の文書を作った）なのに、展開の印が、依頼の記録にも、取り込みの記録の expandedBy にも無い（消えたか、書き換えられた）。印のある組として点検を続ける。依頼の記録の heavyProvenance と、取り込みの記録の expandedBy の "${id}" を戻す`
      : entry?.missing === 'intake'
      ? `取り込みの記録の expandedBy には、依頼 ${id} が展開した組の印があるのに、その依頼の記録（intake.json の heavyProvenance）に印が無い（片方だけ消えたか、書き換えられた）。印のある組として点検を続ける。依頼の記録の印を戻す`
      : `依頼 ${id} の記録（intake.json の heavyProvenance）には、道具が展開した組の印があるのに、取り込みの記録の expandedBy に無い（片方だけ消えたか、書き換えられた）。印のある組として点検を続ける。取り込みの記録の expandedBy に "${id}" を戻す`);
  }
  if (Array.isArray(record.knownAnswerers)) knownAnswererNames.set(model, record.knownAnswerers.filter(name => typeof name === 'string' && name.trim()).map(name => parseRespondent(name).name ?? name.trim()));
  // 骨子の合意の記録と合う観点の行（templateGaps が、骨子の合意と書いた重い観点の行をこの一覧と照らす）。同じ ID の記録が 2 件以上ある時は、どれとも合わせない。
  const briefEntries = Array.isArray(record.briefAgreements) ? record.briefAgreements : [];
  briefAgreedRows.set(model, new Set(briefEntries.filter(entry => briefEntries.filter(other => other.id === entry.id).length === 1 && briefAgreementMatches(model, entry)).map(entry => entry.id)));
  const answerDocuments = model.documents.filter(document => document.part === '回答の記録').map(document => document.path);
  const textOfPath = new Map(files.map(file => [String(file.path).replaceAll('\\', '/'), String(file.text)]));
  const sectionsOf = new Map(answerDocuments.map(path => [path, answerImportSections(textOfPath.get(path) ?? '')]));
  const verified = [], claimed = new Set(), recorded = [];
  for (const entry of record.sections) {
    const found = (sectionsOf.get(entry.document) ?? []).filter(section => section.heading === entry.heading);
    if (!found.length) { fail('answer-import-missing', entry.document, null, null, `取り込みの記録にある節「${entry.heading}」が回答の記録に無い（消したか、見出しを書き換えた）`); continue; }
    const [section] = found;
    claimed.add(`${entry.document}\u0000${section.start}`);
    // linkRequired: 今の取り込みが足した節（人が書いた文の行き先を求める）。
    const place = { document: entry.document, start: section.start, end: section.end, ...(entry.linkRequired === true || section.text.includes(WORDS_LINK_NOTE) ? { linkRequired: true } : {}) };
    recorded.push({ ...place, heading: entry.heading });
    if (section.sha256 !== entry.sectionSha256) { fail('answer-import-changed', entry.document, section.start, null, `取り込みの節「${entry.heading}」が、取り込んだ時から書き換えられている（回答の記録は道具が足すだけで、書き換えない）`); continue; }
    verified.push(place);
  }
  // 答え直しの前後は、節の並びで決まる。並びが取り込んだ順（取り込みの記録の順）と違えば失敗にする（節の中身は同じでも、後の答えが前の答えになるため）。
  const lastAt = new Map();
  for (const place of recorded) {
    const before = lastAt.get(place.document);
    if (before && place.start < before.start) fail('answer-import-changed', place.document, place.start, null, `取り込みの節「${place.heading}」が、先に取り込んだ節「${before.heading}」より前にある（取り込んだ後に節の並びが変わった。答え直しの前後は並びで決まるので、取り込みの記録の順に節を戻す）`);
    else lastAt.set(place.document, place);
  }
  for (const [path, sections] of sectionsOf) {
    for (const section of sections) {
      if (!claimed.has(`${path}\u0000${section.start}`)) fail('answer-import-unrecorded', path, section.start, null, `取り込みの節「${section.heading}」が取り込みの記録に無い（取り込みの CLI で足した節でない）`);
    }
  }
  const insideAny = (answer, list) => list.some(section => section.document === answer.document && answer.line >= section.start && answer.line <= section.end);
  const allSections = [...sectionsOf].flatMap(([document, sections]) => sections.map(section => ({ document, start: section.start, end: section.end })));
  for (const answer of model.answers) {
    if (blank(answer.columns[SCREEN_ANSWER_COLUMN]) || insideAny(answer, allSections)) continue;
    fail('answer-import-unrecorded', answer.document, answer.line, answer.id, `${answer.id} の行に版の列があるのに、取り込みの節の外にある（画面からの答えは取り込みの CLI が足した節の行だけを数える）`);
  }
  // 人が書いた 1 文ずつに、入れた行か入れない理由が結んであるか（取りこぼしの点検）。
  for (const entry of unlinkedHumanWords(model, verified)) fail(WORDS_LINK_ERROR_CODE, entry.document, entry.line, null, unlinkedDetail(entry));
  // 答える人の表の、依頼した人の知らない名前に、聞いてよいかの未決があるか（印のある組だけ）。
  const answererDocument = (model.tables ?? []).find(table => table.header.includes('呼び名'))?.document ?? null;
  for (const gap of newAnswererGaps(model, verified)) fail(NEW_ANSWERER_ERROR_CODE, answererDocument, gap.line, gap.issue, gap.detail);
  // 人が画面で答えた後に、題が書き換わった未決（印のある組だけ）。
  for (const entry of retitledAnswers(model, verified)) fail(ANSWER_TITLE_ERROR_CODE, entry.document, entry.line, entry.id, `${entry.id} の題が、${entry.person ?? '答えた人'}が回答の画面で答えた時の題と違う。答えた時の題は「${entry.asked}」。題を元に戻すか、もう一度画面で答えてもらう（今の題への答えとは数えません）`);
  answeredValueRows.set(model, answeredValueRowSet(model, verified));
  // 重い前提の印は、照合の通った節の印だけで数える（screenMarkState で確かめた行）。
  const markState = screenMarkState(model, { verified, accept: answer => insideAny(answer, verified) });
  for (const definition of Object.values(model.definitions)) {
    if (!['REQ', 'BR', 'NF'].includes(definition.kind) || definition.status !== AGREED || !isAiAdded(definition.source)) continue;
    if (!rowWeight(model, definition.id).heavy) continue;
    if (confirmedIn(markState, definition.id)) continue;
    fail('heavy-mark-not-from-screen', definition.document, definition.line, definition.id, `AI が足した重い行 ${definition.id} が合意なのに、照合の通った画面からの取り込みに印 ○ が無い（重い前提の印は画面の取り込みでなければ数えない）`);
  }
  // 作る前に決める重い問いを閉じたら、照合の通った節に、その問いの決まった答えの行が要る（会話の答えでは閉じない）。
  const screenAnswered = new Set();
  for (const answer of screenDecidedAnswers(model, verified)) {
    screenAnswered.add(answer.id);
    for (const issueId of answer.issues) screenAnswered.add(issueId);
  }
  for (const issue of model.issues) {
    // 閉じた重い問いでは決める時を見ない（承認の止め approvalBlockers の heavyWithoutScreen と揃える。後で決める重い問い）。
    if (isOpenIssue(issue) || !issueWeight(model, issue.id).heavy || screenAnswered.has(issue.id)) continue;
    fail('heavy-answer-not-from-screen', issue.document, issue.line, issue.id, `重い問い ${issue.id} が閉じている（状態: ${issue.status ?? '—'}）のに、照合の通った画面からの取り込みに、その問いの決まった答えが無い（重い問いの答えは画面の取り込みでなければ数えない。会話で聞いた答えも画面で本人に確かめる）`);
  }
  errors.sort(compareEntries([...ANSWER_IMPORT_ERROR_CODES, PROVENANCE_MARK_ERROR_CODE, WORDS_LINK_ERROR_CODE, NEW_ANSWERER_ERROR_CODE, ANSWER_TITLE_ERROR_CODE]));
  return { errors, verified, sections: recorded.map(({ heading, ...place }) => place) };
}

// 回答の記録の行が、節の一覧（{ document, start, end }）のどれかの中にあるか。
const insideSections = (answer, list) => list.some(section => section.document === answer.document && answer.line >= section.start && answer.line <= section.end);
/** 照合の通った書き出しの印（版の頭 12 字）ごとの、答えた人（1 つの書き出しは 1 人の答え）。 */
export const exportPeople = (model, verified = []) => new Map([
  ...model.answers.filter(answer => insideSections(answer, verified)).map(answer => [textOf(answer.columns[EXPORT_COLUMN]), textOf(answer.answeredBy)]),
  ...screenHumanNotes(model, verified, { every: true }).map(note => [note.exportSha, note.person]),
].filter(([sha, person]) => sha && person));

/**
 * 照合の通った画面からの取り込みの節（checkAnswerImports の verified）にある、決まった答えの行
 * （答えが空でなく、未定・分からない・未確認を含まない）。heavy-answer-not-from-screen と承認の止め（approvalBlockers）が使う。
 * @returns {import('./requirements-model.mjs').AnswerRecord[]}
 */
/**
 * 重い観点の行のうち、値が空で、未決の列が指す未決が 1 つも開いていない物（指す未決の全部が閉じているのに、値に答えが入っていない）。
 * 開いた未決（後で決めるにした物を含む）を指す行と、未決の列が空の行（観点の被覆の点検が見る）は入れない。指す未決が不採用・取り下げだけの行も入れない。
 * @returns {{ id: string, document: string, line: number, detail: string }[]}
 */
export function answeredValueMissingRows(model, verified = []) {
  const decided = screenDecidedAnswers(model, verified).filter(answer => !NOT_ASKED.test(answer.answer));
  const rows = [];
  for (const definition of Object.values(model.definitions)) {
    if (definition.kind !== 'NF' || !adopted(definition) || !blank(definition.columns?.['値'])) continue;
    const aspect = String(definition.columns?.['観点'] ?? '').trim();
    if (!HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect)) continue;
    const issues = parseRelationCell(definition.columns?.['未決'] ?? '', ['ISS']).map(reference => model.issues.find(issue => issue.id === reference.id)).filter(Boolean);
    if (!issues.length || issues.some(issue => isOpenIssue(issue))) continue;
    const settled = issues.filter(issue => /^決定/.test(String(issue.status ?? '').trim()) || decided.some(answer => answer.id === issue.id));
    if (!settled.length) continue;
    const parts = settled.map(issue => {
      const answer = decided.filter(entry => entry.id === issue.id && textOf(entry.answeredBy) === issue.answerer?.name).sort(placeOrder).pop() ?? null;
      const text = answer ? screenAnswerText(answer) : null;
      const exportSha = answer ? textOf(answer.columns[EXPORT_COLUMN]) : null;
      return text && exportSha
        ? `問い ${issue.id} の答え「${text.trim()}」が、この行の値に入っていない（AI が、値にこの文を 1 字も変えずに入れ、出どころに「画面の答え ${exportSha} ${issue.id}」を書く。人の操作は要りません）`
        : `問い ${issue.id} は閉じている（状態: ${issue.status ?? '—'}）のに、この行の値が空で、答える人の画面の決まった答えも無い（その未決を開き直して、答える人の回答の画面で聞く）`;
    });
    rows.push({ id: definition.id, document: definition.document, line: definition.line, detail: `重い観点「${aspect}」の行 ${definition.id} の値が空: ${parts.join('。')}` });
  }
  return rows.sort((a, b) => compareIds(a.id, b.id));
}
export function screenDecidedAnswers(model, verified = []) {
  // 印の行（前提の行と、後で決める重い未決の「決めてよい」の ○ × ？）は問いの答えに数えない（○ で問いを閉じない）。
  // 印のある組では、答えた時の題が今の題と同じ答えだけ（題を書き換えた後の問いへの答えとは数えない）。
  // 同じ問いへの、同じ人の答えは、最も後の物だけ（答え直す前の答えは数えない）。
  const gone = supersededIn(model, verified);
  return model.answers.filter(answer => insideSections(answer, verified) && !isImportedMarkRow(answer) && !blank(answer.answer) && !UNDECIDED_ANSWER.test(answer.answer) && answerBoundToIssue(model, answer) && !gone.has(answer));
}

// ---- 画面の移り変わり（点検の知らせと承認の止めが同じ物を数える） ----

const SCREEN_TRANSITIONS_CODE = 'screen-transitions-missing';
const SCREEN_INITIAL = '（はじめ）';
/**
 * 画面の行と画面の移り変わりの行の今の姿（純粋な関数）。
 * screens は画面の行（種類 UI。不採用・取り下げを除く）。transitions は移り変わりの行の数（空欄の印だけの行と、元の画面か
 * 行き先の画面の片方だけが空欄の印の行は数えない。モデルが分けている）。
 * unknown は、元の画面か行き先の画面が、画面の表の ID（セルの最初の ID）でも「（はじめ）」でもない行（words はその語。
 * 片方だけが空欄の印の行も入る。知らせは出す）。
 * @returns {{ screens: object[], transitions: number, unknown: { document: string, line: number, words: string[] }[] }}
 */
export function screenFlowState(model) {
  const screens = Object.values(model.definitions).filter(definition => definition.kind === 'UI' && adopted(definition)).sort((a, b) => compareIds(a.id, b.id));
  const isScreen = text => { const id = /[A-Z]+-\d+/.exec(text)?.[0]; return Boolean(id) && model.definitions[id]?.kind === 'UI'; };
  const unknown = [];
  const openRows = new Set(model.screenTransitionsOpen ?? []);
  const rows = [...(model.screenTransitions ?? []), ...openRows].sort((a, b) => (a.document === b.document ? a.line - b.line : 0));
  for (const row of rows) {
    const words = [...new Set([row.from, row.to].filter(text => text !== SCREEN_INITIAL && !isScreen(text)))];
    if (words.length) unknown.push({ document: row.document, line: row.line, words: words.map(word => word || '空'), ...(openRows.has(row) ? { open: true } : {}) });
  }
  return { screens, transitions: (model.screenTransitions ?? []).length, unknown };
}

// ---- 承認の止め（まとまりごと） ----
//
//   screenTransitionsMissing  このまとまりに画面の行（種類 UI。不採用・取り下げを除く。どのまとまりにも結ばない画面は全部のまとまりに数える）が
//                       あるのに、製品の画面の移り変わりの行が 0 の時の、その画面の行。回答の画面は止めない（templateGaps に入れない）
// 承認を止める物（どれか 1 件でも残れば canApprove: false）:
//   stopping            開いた未決で、承認の列が 止める（全部）か、このまとまりを含む 止める（…）
//   unreadable          開いた未決で、承認の列が読めない（このまとまりに及ぶか、どのまとまりにも及ばない物）
//   heavyWithoutScreen  重い未決（issueWeight）で、照合の通った画面の取り込みに、答える人の決まった答えが無い物。
//                       開いた物は、決める時が作る前で、上の 2 つに入らない物（止めない にした物）。閉じた物は、決める時を見ない
//   unmarkedHeavy       AI が足した重い行（要求・業務の決まり・非機能。不採用・取り下げを除く）で、照合の通った画面の印 ○ が無い物
//                       （状態が合意でも）。重い例で、照合の通った画面の取り込みに、答える人の決まった答えが無い物
//                       （会話・依頼から書いた人の答えは数えない）。値が空で、その観点の問いを後で決めてよいと本人が確かめた重い観点の行は除く
//   laterUnconfirmed    後で決める重い未決（isDeferredHeavyIssue）で、答える人の照合の通った「〈ID〉は〈決める時〉に決めてよい」の
//                       ○（決める時と題の文の指紋に合う物）が無い物
// 止めない（数と中身を出す）: lightUnconfirmed  AI が足した軽い行で状態が合意でない物と、AI が足した軽い例で人の答えが無い物。
//   lightStopping  stopping のうち、承認の列から来る重さを除くと軽い未決（重い非機能の観点の行に結ぶ未決は重いので入らない。
//                  骨子の未決・重い依頼の問いも数えない）。
// 「分からない」は答えに数えない（点検の check 7 の hasScreenAnswer とは違う）。画面の答えは、答えた人が未決・例の答える人と
// 同じ時だけ数える。例の人の答えの「まだ聞いていない」は、先頭に無くても答え無しとして扱う。
// 未決・行の範囲: 未決はこのまとまりに及ぶ物（issueUnits）と、どのまとまりにも及ばない物。行はこのまとまりに結ぶ物（unitsOf）と、
// どのまとまりにも結ばない物（上流の要求への参照が無い共有の正本の行。全部のまとまりに及ぶ）。
// 「まだ聞いていない」も選んだ答えの側だけで見る（補足の文に書いた物は数えない。点検と承認で揃える）。
const NOT_ASKED = { test: text => /まだ聞いていない/.test(chosenPart(text)) };
const decidedText = text => !blank(text) && !UNDECIDED_ANSWER.test(text) && !NOT_ASKED.test(text);

/**
 * 照合の通った画面の取り込み（verified）に、答える人の決まった答えがあるかを返す関数を作る（承認の止めと、回答用紙が
 * 会話で聞いた重い例を問いに戻す判定で同じ物を使う）。行の ID か未決の列がその ID で、答えた人が答える人と同じ行だけを数える。
 * @returns {(id: string, answerer: string|null) => boolean}
 */
export function screenAnswerLookup(model, verified = []) {
  const screenAnswers = screenDecidedAnswers(model, verified).filter(answer => !NOT_ASKED.test(answer.answer));
  return (id, answerer) => screenAnswers.some(answer => (answer.id === id || answer.issues.includes(id))
    && answerer !== null && textOf(answer.answeredBy) === answerer);
}

// ---- 雛形の残りと非機能の観点 ----
const TEMPLATE_MARK = '未確定';
// 目的と範囲の文書の、雛形のまま残してはいけない節。
export const PRODUCT_REQUIRED_SECTIONS = Object.freeze(['背景と目的', '範囲', '利用者と関係者']);
const NOT_APPLICABLE = /^該当なし[（(]\s*\S[^]*[）)]$/;
const idCellIndex = header => header.findIndex(cell => cell === 'ID' || cell.endsWith('ID'));
const isIdCell = text => /^[A-Z]+-\d+$/.test(String(text ?? '').trim());
const nonFunctionalTable = table => table.section?.h2 === '非機能' && idCellIndex(table.header) >= 0;
// 1 件 1 文書（front matter の欄の行を持つ文書）と、その文書が定義した 1 件（重複で別の場所の定義になった物は除く）。文書のパスの順。
function idDocumentDefinitions(model) {
  return model.documents.filter(document => document.fieldLines && document.id)
    .map(document => ({ document, definition: model.definitions[document.id] }))
    .filter(({ document, definition }) => definition && definition.document === document.path)
    .sort((a, b) => compareCodePoints(a.document.path, b.document.path));
}
// 受入条件の本文が雛形の「未確定」のまま（「- AC-NN: 未確定（要求: …）」）。
const TEMPLATE_ACCEPTANCE = /^未確定(?:\s*[（(]|$)/;

/**
 * 雛形の残り・覆っていない非機能の観点・重い観点の仮の答え・答える人の無い未決（純粋な関数）。
 * 点検（checkRequirements）と承認の止め（approvalBlockers）が同じ物を数える。
 * @param {object} model  parseRequirementSet の結果
 * @returns {{ templateRows: Gap[], uncoveredAspects: Gap[], heavyAspectProvisional: Gap[], answererMissing: Gap[] }}
 *   Gap は { id, document, line, detail }（id は行の ID か観点の名前。無ければ null）。
 */
export function templateGaps(model) {
  if (!model || !model.definitions) throw new TypeError('templateGaps の model は parseRequirementSet の結果です。');
  const partByDocument = new Map(model.documents.map(document => [document.path, document.part]));
  const gap = (id, document, line, detail) => ({ id, document: document ?? null, line: line ?? null, detail });
  const templateRows = [], uncoveredAspects = [], heavyAspectProvisional = [], answererMissing = [];
  // (a) 雛形の行の残り: ID の列か先頭の列が「未確定」の行（回答の記録は除く）。観点の行は (b) で数える（2 重に数えない）。
  for (const table of model.tables ?? []) {
    if (partByDocument.get(table.document) === '回答の記録') continue;
    const idIndex = idCellIndex(table.header);
    const aspectIndex = nonFunctionalTable(table) ? table.header.indexOf('観点') : -1;
    for (const row of table.rows) {
      const first = String(row.cells[0] ?? '').trim(), idText = idIndex >= 0 ? String(row.cells[idIndex] ?? '').trim() : null;
      if (first !== TEMPLATE_MARK && idText !== TEMPLATE_MARK) continue;
      if (aspectIndex >= 0 && NON_FUNCTIONAL_ASPECTS.includes(String(row.cells[aspectIndex] ?? '').trim())) continue;
      templateRows.push(gap(isIdCell(idText) ? idText : null, table.document, row.line,
        `雛形の行が「${TEMPLATE_MARK}」のまま残っている（${table.section?.h2 ?? '—'} の表: ${row.cells.join(' | ')}）`));
    }
  }
  // 1 件 1 文書の front matter の欄が「未確定」のまま（要求の文書の 目標・優先度 など。表の行の列と同じに見る）。
  for (const { definition, document } of idDocumentDefinitions(model)) {
    for (const [name, text] of Object.entries(definition.columns)) {
      if (String(text ?? '').trim() !== TEMPLATE_MARK) continue;
      templateRows.push(gap(definition.id, document.path, document.fieldLines?.[name] ?? definition.line,
        `雛形の欄が「${TEMPLATE_MARK}」のまま残っている（${definition.id} の ${name}）`));
    }
  }
  // 受入条件の本文が雛形の「未確定」のまま。
  for (const definition of Object.values(model.definitions).filter(item => item.kind === 'AC').sort((a, b) => compareIds(a.id, b.id))) {
    if (!TEMPLATE_ACCEPTANCE.test(String(definition.body ?? '').trim())) continue;
    templateRows.push(gap(definition.id, definition.document, definition.line, `受入条件の本文が雛形の「${TEMPLATE_MARK}」のまま残っている（${definition.id}: ${definition.body}）`));
  }
  // 目的と範囲の文書の節（背景と目的・範囲・利用者と関係者）が「未確定」のまま。
  const product = model.documents.find(document => document.part === '製品');
  // 文に出す名前は、この組に実際にある目的と範囲の文書の名前（拡張子なし。前の版までに作った組では 00-製品 で、文の字面は前の版と同じ）。
  const productLabel = documentLabel(product?.path ?? PRODUCT_DOCUMENT_NAME);
  if (product) {
    for (const heading of PRODUCT_REQUIRED_SECTIONS) {
      const headingLine = (model.prose ?? []).find(entry => entry.document === product.path && entry.section?.h2 === heading && entry.text === heading);
      if (!headingLine) continue;
      const text = (model.prose ?? []).filter(entry => entry.document === product.path && entry.section?.h2 === heading && entry.line !== headingLine.line)
        .map(entry => entry.text.trim()).filter(value => value && value !== TEMPLATE_MARK);
      const rows = (model.tables ?? []).filter(table => table.document === product.path && table.section?.h2 === heading)
        .flatMap(table => table.rows).filter(row => !row.cells.every(cell => EMPTY.test(String(cell).trim())) && String(row.cells[0] ?? '').trim() !== TEMPLATE_MARK);
      if (!text.length && !rows.length) templateRows.push(gap(null, product.path, headingLine.line, `${productLabel} の「${heading}」の節が「${TEMPLATE_MARK}」のまま（中身が無い）`));
    }
  }
  // (b) 非機能の観点の被覆。重い観点は、AI の仮の答えを置かない。
  const overall = model.documents.find(document => document.part === '全体');
  const tables = (model.tables ?? []).filter(table => nonFunctionalTable(table) && table.header.includes('観点'));
  const issueIds = new Set(model.issues.map(issue => issue.id));
  const briefAgreed = briefAgreedRowIds(model);
  const answeredValues = answeredValueRowIds(model);
  for (const aspect of NON_FUNCTIONAL_ASPECTS) {
    const rows = tables.flatMap(table => table.rows.filter(row => String(row.cells[table.header.indexOf('観点')] ?? '').trim() === aspect).map(row => ({ table, row })));
    let covered = false;
    for (const { table, row } of rows) {
      const cell = name => { const index = table.header.indexOf(name); return index < 0 ? '' : String(row.cells[index] ?? '').trim(); };
      const id = String(row.cells[idCellIndex(table.header)] ?? '').trim();
      if (!isIdCell(id) || CLOSED_ROW.test(cell('状態'))) continue;
      const value = cell('値');
      const notApplicable = NOT_APPLICABLE.test(value);
      const concrete = !notApplicable && !EMPTY.test(value) && !/^該当なし/.test(value) && !UNDECIDED_WORDS.test(value);
      const issues = parseRelationCell(cell('未決'), ['ISS']).map(reference => reference.id).filter(issueId => issueIds.has(issueId));
      if (notApplicable || concrete || issues.length) covered = true;
      // 「該当なし（理由）」も、AI が置いた物は仮の答えに数える（重い観点を外すかは答える人が決める）。人が答えた「該当なし」は止めない。
      // 答える人の画面の答えの文をそのまま入れた行（照合の通った取り込みと照らして ○ と数えた行）は、AI の仮の答えでない。
      if (HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect) && (concrete || notApplicable) && isAiAdded(cell(SOURCE_COLUMN)) && cell('状態') !== AGREED && !answeredValues.has(id)) {
        heavyAspectProvisional.push(gap(id, table.document, row.line, `重い観点「${aspect}」の行に AI の仮の答え「${value}」がある（重い観点は値を空にして未決にし、答える人の画面で聞く）`));
      } else if (HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect) && claimsBriefChoice(cell(SOURCE_COLUMN)) && !briefAgreed.has(id)) {
        // 出どころが「骨子の 1 枚で選んだ答え」なのに、骨子の合意の記録（展開が書く）と合わない行。出どころにそう書いただけの行・展開の後に
        // 値を書き換えた行・記録の無い行は、人の答えとして数えない。
        heavyAspectProvisional.push(gap(id, table.document, row.line, `重い観点「${aspect}」の行の出どころが骨子の 1 枚で選んだ答えなのに、骨子の合意の記録（${ANSWER_IMPORT_RECORD_NAME} の briefAgreements）に、この行の ID・観点・値「${value}」・版と合う物が無い（展開が入れた行を書き換えたか、出どころにそう書いただけ。値を空にして未決にし、答える人の画面で聞く）`));
      }
    }
    if (!covered) {
      const place = rows[0] ?? null;
      uncoveredAspects.push(gap(aspect, place?.table.document ?? overall?.path ?? null, place?.row.line ?? null,
        `非機能の観点「${aspect}」に、ID のある行で値（測れる文）・「該当なし（理由）」・未決の ID のどれかを持つ物が無い${tables.length ? '' : '（非機能の表に「観点」の列が無い。雛形の観点ごとの行を足す）'}`));
    }
  }
  // (c) 答える人が「未確定」か空の、開いた未決（人として扱わず、回答の画面を作らない）。
  for (const issue of model.issues) {
    if (isOpenIssue(issue) && issue.answerer.name === null) answererMissing.push(gap(issue.id, issue.document, issue.line, `未決の答える人が「${issue.answerer.text || '空'}」（${productLabel} の答える人の表の人を書く）`));
  }
  return { templateRows, uncoveredAspects, heavyAspectProvisional, answererMissing };
}

// templateGaps の 4 つの一覧と、点検の code の対応（AI が埋める物。requirements-next-steps.mjs の AI_FILL_CODES と同じ 4 つ）。
export const AI_FILL_GAP_CODES = Object.freeze({
  templateRows: 'template-row-left', uncoveredAspects: 'non-functional-aspect-uncovered', heavyAspectProvisional: 'heavy-aspect-provisional', answererMissing: 'unknown-answerer',
});

/**
 * まとまり 1 つに数える AI が埋める物（templateGaps をまとまりに割り当てた物。純粋な関数）。承認の止め（approvalBlockers）と
 * 回答の画面の止め（answerScreenHolds）が同じ判定を使う。
 * まとまりの文書の雛形の行は、そのまとまりの物だけを数える（共有の正本の行と非機能は製品に 1 組なので、どのまとまりにも数える）。
 * 1 件 1 文書（要求の文書。欄・業務での使われ方の行・受入条件の本文）は、属する先（front matter の まとまり）がこのまとまりの物だけを数える。
 * @returns {{ templateRows: Gap[], uncoveredAspects: Gap[], heavyAspectProvisional: Gap[], answererMissing: Gap[] }}
 */
export function unitFillGaps(model, unit, gaps = templateGaps(model)) {
  const unitPath = model.units.find(entry => entry.name === unit)?.path ?? null;
  const unitDocuments = new Set(model.documents.filter(document => document.unit).map(document => document.path));
  // 属する先が無い・空・まとまりの一覧に無い名前の文書（属する先の欄を持たない種類も）は、どこにも結ばない物と同じく全部のまとまりに数える。
  const unitNameSet = new Set(model.units.map(entry => entry.name));
  const ownerByDocument = new Map(model.documents.filter(document => document.fieldLines).map(document => [document.path, document.owner ?? null]));
  const ownedBy = path => { const owner = ownerByDocument.get(path); return owner && unitNameSet.has(owner) ? owner : null; };
  const reaches = issue => { if (!issue) return true; const units = issueUnits(model, issue.id); return !units.length || units.includes(unit); };
  const templateRows = gaps.templateRows.filter(row => (ownerByDocument.has(row.document) ? (ownedBy(row.document) ?? unit) === unit
    : !unitDocuments.has(row.document) || row.document === unitPath));
  const answererMissing = gaps.answererMissing.filter(row => reaches(model.issues.find(issue => issue.id === row.id)));
  return { templateRows, uncoveredAspects: gaps.uncoveredAspects, heavyAspectProvisional: gaps.heavyAspectProvisional, answererMissing };
}

/**
 * 回答の画面の止め（純粋な関数）。AI が埋める物（templateGaps の 4 つ）が残るまとまりの問いは、回答の画面に出さない。
 * まとまりへの割り当ては承認の止めと同じ unitFillGaps（共有の文書の物は全部のまとまりに数えるので、全部のまとまりが止まる）。
 * まとまりの無い組で AI が埋める物が残る時も全部止める。
 * @returns {{ total: number, counts: Record<string, number>, units: { unit: string, total: number, counts: Record<string, number> }[], held: Set<string>, all: boolean }}
 *   total・counts は組の全体の件数（code → 件数。0 件の code は書かない）。held は止まったまとまりの名前。all は全部止まるか。
 */
export function answerScreenHolds(model) {
  const gaps = templateGaps(model);
  const countsOf = lists => Object.fromEntries(Object.entries(AI_FILL_GAP_CODES).filter(([key]) => lists[key].length).map(([key, code]) => [code, lists[key].length]));
  const sum = counts => Object.values(counts).reduce((total, value) => total + value, 0);
  const counts = countsOf(gaps);
  const total = sum(counts);
  const units = model.units.map(entry => { const unitCounts = countsOf(unitFillGaps(model, entry.name, gaps)); return { unit: entry.name, total: sum(unitCounts), counts: unitCounts }; })
    .filter(entry => entry.total > 0);
  const held = new Set(units.map(entry => entry.unit));
  const all = total > 0 && (model.units.length === 0 || held.size === model.units.length);
  return { total, counts, units, held, all };
}

// ---- 中身が 0 件の要件と、機能とデータの対応の列（点検では知らせ。新しい承認は断る） ----
// 雛形の行を埋めずに全部消すと、雛形の残り（templateGaps）は 0 件になる。何を作るかが空のまま承認にならないように、行が無い事そのものを数える。
// 点検（requirements check）は失敗にしない（前からある案件の合否を変えない）。まとまりの承認（approvalBlockers）は blocks の物を止める。
// 行の有無でなく中身で数える（番号だけの行・「—」・TODO の行は数えない。hollowText）。知らせと断りの文は、行が無いのか、行はあるが中身が無いのかを言う。
//   product-without-goal                 目的と範囲の文書の「目標と測り方」の表の目標（採用の行で、目標の欄に中身のある物）が 0 件。製品に 1 組なので、どのまとまりの承認も止める
//   unit-without-requirement             まとまりの要求（採用の行で、題に中身のある物）が 0 件
//   unit-without-acceptance              まとまりの受入条件（本文に中身があり、不採用・取り下げの要求だけの物でない物）が 0 件。
//                                        採用の要求の全部が「受入条件をまだ書けない行」（acceptancePending）の時は止めない
// 機能の要求（種類: 機能）が 0 件でも、ほかの種類の要求があるまとまり（権限・運用などの決まりだけを持つまとまり）は正しい形なので、数えない。
//   data-matrix-unknown-column           機能とデータの対応の見出しの番号が、データの一覧に無い。製品に 1 つの表なので、どのまとまりの承認も止める
//   data-matrix-duplicate-column         機能とデータの対応に同じ番号の列が 2 つ以上ある（後の列の印だけが読まれる）。同上
// 中身の無い字: 空・「—」・「-」・「未確定」・「未定」・TODO・TBD（EMPTY の語も同じに見る）と、それだけに記号や空白が付いた物
// （「（未定）」「TODO:」「**TBD**」）。語のほかに字が続く文（「未定の受注を一覧で見られる」）は中身がある。
// 正規表現で端を削らない（記号の長い欄でも、字数に比例する時間で終わる）。
const HOLLOW_WORDS = /^(?:未定|todo|tbd)$/i;
const EDGE_SYMBOL = /^[\p{P}\p{S}\s]$/u;
const GOAL_SECTION = '目標と測り方';
export function hollowText(value) {
  const letters = [...String(value ?? '').normalize('NFKC')];
  let start = 0, end = letters.length;
  while (start < end && EDGE_SYMBOL.test(letters[start])) start += 1;
  while (end > start && EDGE_SYMBOL.test(letters[end - 1])) end -= 1;
  const text = letters.slice(start, end).join('');
  return EMPTY.test(text) || HOLLOW_WORDS.test(text);
}
// 受入条件の本文から、結ぶ先の括弧（「（要求: REQ-01）」「（決まり: BR-01）」）を除いた文。
const ACCEPTANCE_LINK = /[（(](?:要求|決まり)[:：][^（）()]*[）)]/g;
const acceptanceText = definition => String(definition.body ?? definition.name ?? '').replace(ACCEPTANCE_LINK, '');
// 受入条件が結ぶ要求（本文の「（要求: …）」。無ければ、受入条件を書いた要求の文書の要求）の全部が閉じた行か。結ぶ要求が無い物は閉じたと見ない。
function closedOnly(model, definition) {
  const linked = (definition.requirements ?? []).map(id => model.definitions[id]).filter(Boolean);
  const host = model.documents.find(document => document.path === definition.document && document.id);
  const owners = linked.length ? linked : [host ? model.definitions[host.id] : null].filter(item => item && item.kind === 'REQ');
  return owners.length > 0 && owners.every(owner => !adopted(owner));
}
export const SCOPE_GAP_NOTICE_CODES = Object.freeze([
  'product-without-goal', 'unit-without-requirement', 'unit-without-acceptance', 'data-matrix-unknown-column', 'data-matrix-duplicate-column',
]);
const SCOPE_GAP_REDRAW = '書いた後に表示を作り直す（requirements views --tier 2|3 --write）';
// code → 次の手（点検の知らせ・承認の断り・承認の 1 枚が同じ文を出す）。
export const SCOPE_GAP_STEPS = Object.freeze({
  'product-without-goal': `AI が目的と範囲の文書の「目標と測り方」の表に、この製品で何ができるようになるかと、どう測るかを 1 行以上書く（requirements fill の「目標と測り方」の表でも書ける）。${SCOPE_GAP_REDRAW}`,
  'unit-without-requirement': `AI がこのまとまりの要求を 1 件以上書く（要求/ の要求の文書か、まとまりの文書の要求の表。何をできるようにするかを書く）。${SCOPE_GAP_REDRAW}`,
  'unit-without-acceptance': `AI がこのまとまりの要求に、できたと確かめられる受入条件を 1 件以上書く（requirements fill の「受入条件」の表でも書ける）。${SCOPE_GAP_REDRAW}`,
  'data-matrix-unknown-column': `AI が 22-データ の「データの一覧」にそのデータの行を足すか、「機能とデータの対応」の見出しの番号を一覧の番号に直す（要らない列は消す）。${SCOPE_GAP_REDRAW}`,
  'data-matrix-duplicate-column': `AI が 22-データ の「機能とデータの対応」の、同じ番号の列を 1 つにまとめる（印は残す列へ移す）。${SCOPE_GAP_REDRAW}`,
});

/**
 * 中身が 0 件の要件と、機能とデータの対応の列の誤り（純粋な関数）。
 * @param {object} model  parseRequirementSet の結果
 * @returns {{ code: string, document: string|null, line: number|null, id: string|null, unit: string|null, blocks: boolean, detail: string }[]}
 *   unit はまとまりの名前（null は製品全体で、全部のまとまりに数える）。blocks は新しい承認を止めるか。detail は足りない物（次の手は SCOPE_GAP_STEPS）。
 */
export function scopeGaps(model) {
  if (!model || !model.definitions) throw new TypeError('scopeGaps の model は parseRequirementSet の結果です。');
  const gaps = [];
  const push = (code, document, line, id, unit, blocks, detail) => gaps.push({ code, document: document ?? null, line: line ?? null, id: id ?? null, unit, blocks, detail });
  // まとまりの無い組（要件の組を使わない道・移す前の組）には何も言わない。
  if (!model.units.length) return gaps;
  const idsOf = list => list.map(definition => definition.id).join('、');
  const product = model.documents.find(document => document.part === '製品');
  // 目標は、目的と範囲の文書の「目標と測り方」の表の採用の行で、目標の欄に中身のある物だけを数える。
  const inGoalTable = definition => Boolean(product) && definition.document === product.path && definition.section?.h2 === GOAL_SECTION;
  const adoptedGoals = Object.values(model.definitions).filter(definition => definition.kind === 'G' && adopted(definition)).sort((a, b) => compareIds(a.id, b.id));
  const goalText = definition => (Object.hasOwn(definition.columns ?? {}, '目標') ? definition.columns['目標'] : definition.name);
  const goals = adoptedGoals.filter(definition => inGoalTable(definition) && !hollowText(goalText(definition)));
  if (!goals.length) {
    const table = (model.tables ?? []).find(entry => product && entry.document === product.path && entry.section?.h2 === GOAL_SECTION);
    const hollow = adoptedGoals.filter(definition => inGoalTable(definition));
    const elsewhere = adoptedGoals.filter(definition => !inGoalTable(definition));
    const label = documentLabel(product?.path ?? PRODUCT_DOCUMENT_NAME);
    const found = [
      hollow.length ? `行はあるが、目標の欄に中身が無い: ${idsOf(hollow)}` : null,
      elsewhere.length ? `「${GOAL_SECTION}」でない表に書いた目標は数えない: ${idsOf(elsewhere)}` : null,
    ].filter(Boolean);
    const first = hollow[0] ?? elsewhere[0] ?? null;
    push('product-without-goal', first?.document ?? product?.path ?? null, first?.line ?? table?.line ?? null, first?.id ?? null, null, true,
      `製品の目標が 0 件（${label} の「${GOAL_SECTION}」の表に${found.length ? `中身のある目標の行が無い。${found.join('。')}` : '行が無い'}。何のために作るかが決まらないまま、作るものを承認しない）`);
  }
  for (const unit of model.units) {
    // 要求は、採用の行で、題に中身のある物だけを数える。
    const adoptedRequirements = unit.requirements.map(id => model.definitions[id]).filter(definition => definition && adopted(definition));
    const requirements = adoptedRequirements.filter(definition => !hollowText(definition.name));
    // 受入条件は、本文に中身があり、閉じた（不採用・取り下げの）要求だけの物でない物を数える
    // （数える要求が 1 件も無いまとまりは、要求が 0 件の止めが言うので、閉じた要求の受入条件を重ねて言わない）。
    const criteria = unit.acceptance.map(id => model.definitions[id]).filter(Boolean);
    const hollowCriteria = criteria.filter(definition => hollowText(acceptanceText(definition)));
    const closedCriteria = criteria.filter(definition => requirements.length > 0 && !hollowCriteria.includes(definition) && closedOnly(model, definition));
    const acceptance = criteria.filter(definition => !hollowCriteria.includes(definition) && !closedCriteria.includes(definition));
    if (!requirements.length) {
      const first = adoptedRequirements[0] ?? null;
      push('unit-without-requirement', first?.document ?? unit.path, first?.line ?? null, first?.id ?? null, unit.name, true,
        `まとまり「${unit.name}」の要求が 0 件（${first ? `要求の行はあるが、題に中身が無い: ${idsOf(adoptedRequirements)}。` : ''}何を作るかが空）`);
    }
    if (!acceptance.length) {
      // 採用の要求の全部が、未決の答えを待って受入条件をまだ書けない行なら、今までと同じに止めない（承認の 1 枚の「受入条件がまだ無い」に出る）。
      const waiting = requirements.length > 0 && requirements.every(definition => acceptancePending(model, definition.id));
      const found = [
        hollowCriteria.length ? `受入条件の行はあるが、本文に中身が無い: ${idsOf(hollowCriteria)}` : null,
        closedCriteria.length ? `不採用・取り下げの要求の受入条件は数えない: ${idsOf(closedCriteria)}` : null,
      ].filter(Boolean);
      const first = hollowCriteria[0] ?? closedCriteria[0] ?? null;
      push('unit-without-acceptance', first?.document ?? unit.path, first?.line ?? null, first?.id ?? null, unit.name, !waiting,
        `まとまり「${unit.name}」の受入条件が 0 件（${found.length ? `${found.join('。')}。` : ''}${waiting ? '要求の全部が未決の答えを待っている。未決が決まった時に書く' : 'できたかを確かめる物が無い'}）`);
    }
  }
  const matrix = model.dataMatrix;
  if (matrix) {
    const seen = new Map();
    for (const column of matrix.columns) seen.set(column.id, (seen.get(column.id) ?? 0) + 1);
    for (const [id, count] of seen) {
      if (model.definitions[id]?.kind !== 'DATA') {
        push('data-matrix-unknown-column', matrix.document, matrix.line, id, null, true, `機能とデータの対応の列 ${id} が、データの一覧に無い（見出し「${matrix.columns.find(column => column.id === id).header}」）`);
      }
      if (count > 1) {
        push('data-matrix-duplicate-column', matrix.document, matrix.line, id, null, true, `機能とデータの対応に ${id} の列が ${count} つある（後の列の印だけが読まれ、前の列の印は数えられない）`);
      }
    }
  }
  return gaps;
}

/** 中身が 0 件の要件の知らせ（点検の結果と requirements check の notices に足す。失敗にしない）。次の手を文の終わりに付ける。 */
export function scopeGapNotices(model) {
  return scopeGaps(model).map(gap => ({ code: gap.code, document: gap.document, line: gap.line, id: gap.id,
    detail: `${gap.detail}。${gap.blocks ? 'このままでは、まとまりを承認できない（intake approve が断る）。' : ''}次の手: ${SCOPE_GAP_STEPS[gap.code]}` }));
}

/**
 * まとまり 1 つの承認を止める物を数える（純粋な関数）。
 * @param {{ model: object, verified: { document: string, start: number, end: number }[], unit: string }} input
 *   verified は checkAnswerImports の verified。unit はまとまりの名前（model.units の name）。
 * @returns {{ unit: string, stopping: Blocker[], unreadable: Blocker[], heavyWithoutScreen: Blocker[], unmarkedHeavy: Blocker[],
 *   lightUnconfirmed: string[], templateRows: Blocker[], uncoveredAspects: Blocker[], heavyAspectProvisional: Blocker[], answererMissing: Blocker[],
 *   screenTransitionsMissing: Blocker[], emptyScope: (Blocker & { code: string })[],
 *   canApprove: boolean }}  Blocker は { id, document, line, detail }。並びは ID の順（templateGaps の 4 つは templateGaps の順）。
 */
export function approvalBlockers(input = {}) {
  const model = input?.model;
  // 印の無い組でも、承認の止めは、答え直しの決まり（最も後の答えだけ）で数える。数える間だけ、決まりを効かせる。
  const strict = Boolean(model) && typeof model === 'object' && !latestOnly(model);
  const kept = strict ? answeredValueRows.get(model) : undefined;
  if (strict) {
    strictLatestModels.add(model);
    if (kept !== undefined) answeredValueRows.set(model, answeredValueRowSet(model, input.verified ?? []));
  }
  try { return approvalBlockersOf(input); }
  finally {
    if (strict) { strictLatestModels.delete(model); if (kept !== undefined) answeredValueRows.set(model, kept); }
  }
}
function approvalBlockersOf({ model, verified = [], unit } = {}) {
  if (!model || !model.definitions) throw new TypeError('approvalBlockers の model は parseRequirementSet の結果です。');
  if (!model.units.some(entry => entry.name === unit)) throw new RangeError(`まとまり「${String(unit)}」が正本の組に無い。`);
  const entry = (row, detail) => ({ id: row.id, document: row.document ?? null, line: row.line ?? null, detail });
  const reaches = issue => { const units = issueUnits(model, issue.id); return !units.length || units.includes(unit); };
  // どのまとまりにも結ばない行（上流の要求への参照が無い共有の正本の行）は、未決と同じく全部のまとまりに及ぶとして数える。
  const inUnit = id => { const units = unitsOf(model, id); return !units.length || units.includes(unit); };
  const answeredOnScreen = screenAnswerLookup(model, verified);
  // 重い行の印は、照合の通った節の印だけで数える（点検の heavy-mark-not-from-screen と同じ screenMarkState）。
  const markState = screenMarkState(model, { verified, accept: answer => insideSections(answer, verified) });

  const deferrals = screenDeferrals(model, verified);
  // 後で決めてよいと、答える人が画面で確かめた重い未決か。
  const agreedLater = issue => deferralConfirmed(markState, issue, deferrals) || splitRestSelfDeferred(model, verified, issue);
  // 値が空で、その観点の問い（題の頭に観点の名前がある問い）を後で決めてよいと本人が確かめた重い観点の行: 印を付ける中身が無く、問いも今は
  // 聞かないので、どの画面にも出ない。後で決める問いとして承認の 1 枚に行の名前と一緒に出し、使い始める前の確かめが止めるので、ここでは止めない。
  // 別の事の問いを待つ行（結びは AI が書く列。本人は、その観点を後で決めるとは言っていない）・ほかの開いた問いも待つ行・合意と書いた行・
  // 同じ観点の 2 つ目からの行は止める。
  const waitsOnlyLater = definition => definition.status !== AGREED && isHollowHeavyRow(model, definition) && firstAspectRow(model, definition, adopted)
    && requirementIssues(model, definition.id).filter(isOpenIssue).every(issue => isDeferredHeavyIssue(model, issue)
      && intakeTitleAspect(issue.title) === String(definition.columns?.['観点'] ?? '').trim() && deferralConfirmed(markState, issue, deferrals));
  const stopping = [], unreadable = [], heavyWithoutScreen = [], unmarkedHeavy = [], laterUnconfirmed = [], lightUnconfirmed = [];
  for (const issue of model.issues) {
    const open = isOpenIssue(issue);
    if (open && issue.approval.stops === true && (issue.approval.scope === 'all' || issue.approval.units.includes(unit))) {
      stopping.push(entry(issue, `承認を止める未決（${issue.approval.text}）: ${issue.title}`));
      continue;
    }
    if (open && approvalUnreadable(issue)) {
      if (reaches(issue)) unreadable.push(entry(issue, `承認の列が${issue.approval.text === '' ? '空' : `「${issue.approval.text}」`}で読めない`));
      continue;
    }
    if (!reaches(issue)) continue;
    // 軽い未決で承認の列が止める物（止めはしない。数を承認の 1 枚と点検の知らせに出す）は上の stopping に入っている。
    if (!issueWeight(model, issue.id).heavy) continue;
    // 後で決める重い未決（決める時が作る前でなく、承認の列が止めない）: 答える人の画面の「決めてよい」の ○ が無ければ止める。
    // 決める時は AI が書く列なので、AI の自己申告だけでは重い問いを承認の外に出さない。
    if (open && !decidedBeforeBuild(issue)) {
      if (issue.approval.stops === false && !agreedLater(issue)) {
        // 答える人が「決まらないまま作り始めてよい」と答えているのに、未決の行の列が答えと違う時は、どの列をどう直すかを言う。
        const state = deferralState(issue, deferrals.get(issue.id) ?? null);
        const fix = state.problems.length ? `。${issue.answerer.name} は回答の画面で「決まらないまま作り始めてよい」と答えているが、未決の行が答えと違う。${state.problems.join('。')}と、その答えを数える` : '';
        const name = issue.answerer.name ?? '答える人', refused = deferrals.get(issue.id)?.ok === false;
        const missing = isRequestRaisedIssue(issue) && !fix
          ? `${name} の画面の答えに、決まった答えも、後で決めてよいの答えも無い（回答の画面に、問いそのものが出る）${refused ? `。${name} は「先に決めたい」と答えているので、決める時を「作る前」、承認の列を「止める（まとまり名）」に戻す` : ''}`
          : `${name} が画面で「${issue.when ?? '—'}に決めてよい」と確かめていない`;
        laterUnconfirmed.push(entry(issue, `後で決める重い問い（決める時: ${issue.when ?? '—'}）で、${missing}${fix}`));
      }
      continue;
    }
    if (answeredOnScreen(issue.id, issue.answerer.name)) continue;
    heavyWithoutScreen.push(entry(issue, open
      ? `作る前に決める重い問いが開いていて、承認を止めず、画面からの ${issue.answerer.name ?? '答える人'} の決まった答えが無い`
      : `重い問いが閉じている（状態: ${issue.status ?? '—'}）のに、画面からの ${issue.answerer.name ?? '答える人'} の決まった答えが無い`));
  }
  for (const definition of Object.values(model.definitions)) {
    if (!['REQ', 'BR', 'NF'].includes(definition.kind) || !adopted(definition) || !isAiAdded(definition.source) || !inUnit(definition.id)) continue;
    if (rowWeight(model, definition.id).heavy) {
      if (!confirmedIn(markState, definition.id) && !waitsOnlyLater(definition)) unmarkedHeavy.push(entry(definition, `AI が足した重い行で、照合の通った画面の印 ○（今の文に合い、× ？ が残っていない物）が無い（状態: ${definition.status ?? '—'}）`));
    } else if (definition.status !== AGREED) lightUnconfirmed.push(definition.id);
  }
  // 道具が最初に展開した組: 重い観点の行は、出どころの列に何と書いてあっても、照らせる物が無ければ担当の人の ○ を求める。
  for (const definition of unprovenHeavyRows(model, markState)) {
    if (inUnit(definition.id)) unmarkedHeavy.push(entry(definition, `重い観点「${textOf(definition.columns?.['観点'])}」の行で、骨子の合意の記録とも、照合の通った画面の本人の答え・印 ○ とも合わない（出どころの列に書いただけでは数えない。担当の人の回答の画面で ○ をもらう）`));
  }
  // 道具が展開した組: 出どころを人の言葉と書いた、値の空の重い観点の行が、後で決める問いだけを待つ時も、その観点の問いでなければ止める
  // （上の AI が足した行と同じ決まり。開いたほかの問いを待つ行は、その問いが止める）。
  if (hasHeavyProvenance(model)) for (const definition of Object.values(model.definitions)) {
    if (!adopted(definition) || isAiAdded(definition.source) || !inUnit(definition.id) || !isHollowHeavyRow(model, definition) || waitsOnlyLater(definition) || unmarkedHeavy.some(row => row.id === definition.id)) continue;
    if (requirementIssues(model, definition.id).filter(isOpenIssue).every(issue => isDeferredHeavyIssue(model, issue))) unmarkedHeavy.push(entry(definition, `重い観点「${textOf(definition.columns?.['観点'])}」の値が空で、待っている問いが、この観点を後で決めてよいと本人が確かめた問いでない`));
  }
  // ？ で名指しされた人の印を待っている行（重い・軽いに関係なく。上の unmarkedHeavy に入った行は除く）。
  const waitingMarks = Object.values(model.definitions).filter(definition => ['REQ', 'BR', 'NF'].includes(definition.kind) && adopted(definition) && inUnit(definition.id) && !unmarkedHeavy.some(row => row.id === definition.id))
    .flatMap(definition => { const people = markState.get(definition.id)?.people ?? [], passes = markPasses(people), from = people.find(row => passes.waiting(row.person)); return from ? [entry(definition, `${from.person} が ？ を付けて ${passes.to(from.person)} に聞くように書いた行で、${passes.to(from.person)} の印がまだ無い`)] : []; });
  for (const example of model.examples) {
    if (!inUnit(example.id)) continue;
    if (rowWeight(model, example.id).heavy) {
      if (!answeredOnScreen(example.id, example.answerer.name)) unmarkedHeavy.push(entry(example, `重い例で、画面からの ${example.answerer.name ?? '答える人'} の決まった答えが無い（会話・依頼から書いた答えは数えない）`));
    } else if (isAiAdded(example.columns[SOURCE_COLUMN]) && !(example.answer.answered && decidedText(example.answer.text))) lightUnconfirmed.push(example.id);
  }
  const byId = (a, b) => compareIds(a.id, b.id);
  for (const list of [stopping, unreadable, heavyWithoutScreen, unmarkedHeavy, laterUnconfirmed, waitingMarks]) list.sort(byId);
  lightUnconfirmed.sort(compareIds);
  // 軽い未決なのに承認の列が止める物（stopping のうち。止めを増やすのは AI の判断なので失敗にしない）。
  const lightStopping = stopping.filter(row => lightApartFromStop(model, row.id)).map(row => row.id);
  // 雛形の残り・覆っていない非機能の観点・重い観点の仮の答え・答える人の無い未決（点検と同じ templateGaps。まとまりへの割り当ては
  // unitFillGaps。回答の画面の止め answerScreenHolds も同じ関数を使う）。
  const { templateRows, uncoveredAspects, heavyAspectProvisional, answererMissing } = unitFillGaps(model, unit);
  // 画面があるのに画面の移り変わりの行が 0（図ができない）。AI が表を書くまで承認しない。帳票・処理・連携だけのまとまりは止めない。
  const flow = screenFlowState(model);
  const screenTransitionsMissing = flow.transitions ? [] : flow.screens.filter(definition => inUnit(definition.id))
    .map(definition => entry(definition, `画面の行があるのに、画面の移り変わりの表に行が無い（${definition.name}）`));
  // 中身が 0 件（目標・要求・受入条件）と、機能とデータの対応の列の誤り（scopeGaps の blocks の物。製品全体の物は全部のまとまりに数える）。
  const emptyScope = scopeGaps(model).filter(gap => gap.blocks && (gap.unit === null || gap.unit === unit))
    .map(gap => ({ code: gap.code, id: gap.id, document: gap.document, line: gap.line, detail: gap.detail }));
  // 行き先の無い、人が書いた文（製品全体の物。全部のまとまりの承認を止める）。
  const unlinkedWords = unlinkedHumanWords(model, verified).map(row => ({ id: null, document: row.document, line: row.line, detail: unlinkedDetail(row) }));
  // 値が空で、閉じた未決だけを指す重い観点の行（製品全体の物。全部のまとまりの承認を止める）。
  // 印の無い組の、答え直す前の答えのままの行も、同じ一覧で止める（印のある組では、点検の失敗 answer-not-reflected が止める）。
  const answeredValueMissing = [...answeredValueMissingRows(model, verified), ...(hasHeavyProvenance(model) ? [] : staleAnswerRows(model, verified).map(row => ({ id: row.id, document: row.document, line: row.line, detail: row.detail }))), ...splitRestMissing(model, verified)];
  return {
    screenTransitionsMissing, emptyScope, unlinkedWords, answeredValueMissing,
    unit, stopping, unreadable, heavyWithoutScreen, unmarkedHeavy, laterUnconfirmed, waitingMarks, lightUnconfirmed, lightStopping,
    templateRows, uncoveredAspects, heavyAspectProvisional, answererMissing,
    canApprove: !stopping.length && !unreadable.length && !heavyWithoutScreen.length && !unmarkedHeavy.length && !laterUnconfirmed.length && !waitingMarks.length && !unlinkedWords.length && !answeredValueMissing.length
      && !templateRows.length && !uncoveredAspects.length && !heavyAspectProvisional.length && !answererMissing.length && !screenTransitionsMissing.length && !emptyScope.length,
  };
}

// ---- 収束の知らせ（止めない。正本の組の点検 checkRequirementSet と点検の結果に足す） ----
//   ask-answerer-mismatch  照合の通った画面の答えが「ほかの人に聞く: X」（問いごとに最も新しい物）なのに、その開いた問い（未決・
//                          人の答えの無い例）の答える人が X でない（答える人を変えた時。答える人を変えたら、答える人の列の括弧に元の答えを書く）
//   light-issue-stopping   軽い未決（issueWeight が重くない）で、承認の列が止める物（止めるにした軽い未決。止めを増やすのは AI の判断で、
//                          緩めではないので失敗にしない）。重い非機能の観点の行に結ぶ未決（重い）と、道具が重い問いとして立てた
//                          骨子の未決・重い依頼の問いは出さない
export const CONVERGENCE_NOTICE_CODES = Object.freeze(['ask-answerer-mismatch', 'light-issue-stopping']);
const ASK_ANSWER = new RegExp(`^${UNKNOWN_ANSWER}（${ASK_PREFIX}: (.+)）$`);

/**
 * 収束の知らせ（純粋な関数）。verified は checkAnswerImports の verified。
 * @returns {{ code: string, document: string|null, line: number|null, id: string|null, detail: string }[]}
 */
export function convergenceNotices(model, verified = []) {
  const notices = [];
  const latest = new Map();
  for (const answer of model.answers) {
    if (!insideSections(answer, verified) || isImportedMarkRow(answer)) continue;
    const match = ASK_ANSWER.exec(chosenPart(answer.answer).trim());
    if (!match || match[1].trim() === '—') continue;
    const before = latest.get(answer.id);
    if (!before || placeOrder(before.answer, answer) < 0) latest.set(answer.id, { answer, who: match[1].trim() });
  }
  for (const [id, { answer, who }] of [...latest].sort((a, b) => compareIds(a[0], b[0]))) {
    const issue = model.issues.find(row => row.id === id);
    const example = issue ? null : model.examples.find(row => row.id === id);
    const question = issue ?? example;
    if (!question || (issue && !isOpenIssue(issue)) || (example && example.answer.answered)) continue;
    if (question.answerer?.name === who) continue;
    notices.push({ code: 'ask-answerer-mismatch', document: question.document, line: question.line, id, who,
      detail: `回答の記録 ${answer.document} の ${answer.line} 行目で ${answer.answeredBy ?? '—'} が「${ASK_PREFIX}: ${who}」と答えたのに、${id} の答える人が「${question.answerer?.name ?? '—'}」（答える人を ${who} に変え、括弧に元の答えを書く。例: ${who}（${answer.answeredBy ?? '—'}が書き出し ${textOf(answer.columns[EXPORT_COLUMN]) ?? '—'} で「${ASK_PREFIX}」））` });
  }
  for (const issue of model.issues) {
    if (!isOpenIssue(issue) || issue.approval.stops !== true || !lightApartFromStop(model, issue.id)) continue;
    notices.push({ code: 'light-issue-stopping', document: issue.document, line: issue.line, id: issue.id,
      detail: `軽い未決で、承認の列が「${issue.approval.text}」（止めるのは、道具が重いと判定する物か、答えた人が作る前に決めたいと書いた物だけ）` });
  }
  return notices;
}

// ---- 2 つの事を聞く観点の「片方は、使い始める前までに決める」の候補と、残りの 1 行 ----
// 候補と残りの行の文は、観点の問いの表（INTAKE_ASPECT_QUESTIONS の split）に道具が持つ。AI は、案内の 1 行を写すだけ。
// 答えた人が自分で「使い始める前までに決める」と答えた物なので、残りの行には「後で決めてよいか」の ○ をもう求めない。
// 数えるのは、照合の通った節の、その観点の問い（今の題のまま）への、その問いの答える人の最も後の答えが、その候補の文の時だけ。
/** 残りの行の題の終わりに付く印。 */
export const SPLIT_REST_MARK = '（後で決める残り）';
const SPLIT_REST_WHEN = '使い始める前';
const SPLIT_REST_UNTIL = '（決まるまでの扱い。';
const splitOfAspect = aspect => INTAKE_ASPECT_QUESTIONS[aspect]?.split ?? null;
/** 残りの行の題（観点ごとに 1 つ。道具が決めた文）。 */
export const splitRestTitle = aspect => `「${aspect}」の残り: ${splitOfAspect(aspect).rest.title}${SPLIT_REST_MARK}`;
// 残りを後で決めると言う文（候補の最後の文。道具の文のまま）。決まっている方を直して書いた答えでも、この 1 文がそのまま残っていれば、残りは後で決める。
export const splitRestSentence = split => humanSentences(split.candidate).at(-1);
// 読点・句点・空白の違いは同じ文と見る（写した文から読点を落としても、残りの関門が外れない）。
const looseWords = text => comparable(text).replace(/[\s、，,。．.・]/g, '');
// 「（それまでは、…）」の括弧から後ろは、書き落としても、書き方が違っても（半角の括弧・続けて書いた文）、残りを後で決める文と読む（それまでの扱いを本人が選んだかは splitRestHandlingChosen が見る）。
const restCore = text => looseWords(String(text ?? '').replace(/[（(]それまでは.*$/su, '').replace(/。+$/, ''));
const keepsRest = (said, split) => { const all = humanSentences(said); return all.length > 1 && all.some(sentence => restCore(sentence) === restCore(splitRestSentence(split))); };
const sameSentence = (a, b) => comparable(String(a ?? '').replace(/。+$/, '')) === comparable(String(b ?? '').replace(/。+$/, ''));
/**
 * 今も生きている「片方は後で」の答え（観点の問いごと）。row は、残りの行（題が道具の文と同じ未決。無ければ null）。
 * @returns {{ aspect: string, split: object, issue: object, answer: object, person: string, title: string, row: object|null }[]}
 */
export function splitRestActive(model, verified = []) {
  const found = [];
  for (const issue of model.issues) {
    const aspect = intakeTitleAspect(issue.title), split = aspect ? splitOfAspect(aspect) : null, person = issue.answerer?.name ?? null;
    if (!split || person === null) continue;
    // 答え直しの決まりと同じ: その人の、最も後の答えだけが答え（未回答の行は数えない）。
    const last = model.answers.filter(answer => answer.id === issue.id && insideSections(answer, verified) && !isImportedMarkRow(answer) && !blank(answer.answer)
      && textOf(answer.answeredBy) === person && answeredSameTitle(model, answer)).sort(placeOrder).at(-1);
    const said = last ? screenAnswerText(last) : null;
    if (said === null || !(sameSentence(said, split.candidate) || keepsRest(said, split))) continue;
    const title = splitRestTitle(aspect);
    found.push({ aspect, split, issue, answer: last, person, title, said: comparable(said), row: model.issues.find(row => titleKey(row.title) === titleKey(title)) ?? null });
  }
  return found;
}
/** 残りの未決の行（未決の一覧に、1 行そのまま貼れる形）。skip は、同じ案内で先に示した行の数（ID をずらす）。 */
export function splitRestRow(model, aspect, { answerer, decider = null }, skip = 0) {
  const split = splitOfAspect(aspect), { rest } = split;
  const header = (model.tables ?? []).find(table => table.header.includes(ISSUE_ID_COLUMN))?.header ?? ISSUE_COLUMNS;
  const numbers = model.issues.map(issue => Number(/^ISS-(\d+)$/.exec(issue.id)?.[1] ?? 0));
  const cell = column => {
    if (column === '決めること') return splitRestTitle(aspect);
    if (column === ISSUE_ID_COLUMN) return `ISS-${String(Math.max(0, ...numbers) + 1 + skip).padStart(2, '0')}`;
    if (column === '承認') return '止めない';
    if (column === '戻せるか') return '戻せる';
    if (column === '答える人') return answerer;
    if (column === '決める人') return blank(decider) ? answerer : String(decider).trim();
    if (column === '決める時' || column === 'いつまでに') return SPLIT_REST_WHEN;
    if (column === '困ること') return rest.trouble;
    if (column === '候補') return rest.candidates.map((text, index) => `${'ABCDE'[index]}: ${text}`).join('。');
    if (column.startsWith('仮の答え')) return `${rest.provisional}${SPLIT_REST_UNTIL}${answerer}が、回答の画面で「${splitRestSentence(split)}」と答えた）`;
    if (column === '状態') return '未決';
    return '—';
  };
  return `| ${header.map(cell).join(' | ')} |`;
}
/** 残りの行を未決の一覧に足す案内（残りの行がまだ無い答えごとに 1 件）。skip は、同じ案内で先に示した行の数。 */
export function splitRestGuide(model, verified = [], skip = 0) {
  const file = (model.tables ?? []).find(table => table.header.includes(ISSUE_ID_COLUMN))?.document ?? model.issues[0]?.document ?? null;
  return splitRestActive(model, verified).filter(entry => !entry.row).map((entry, index) => {
    const exportSha = textOf(entry.answer.columns[EXPORT_COLUMN]);
    return { kind: 'split-rest', question: entry.issue.id, file, row: null, table: '未決の一覧', column: null,
      text: splitRestRow(model, entry.aspect, { answerer: entry.person, decider: entry.issue.decider }, skip + index), source: exportSha ? `画面の答え ${exportSha} ${entry.issue.id}` : null,
      todo: `${entry.issue.id} に${entry.person}が「${entry.said}」と答えたので、残りの問いとして、この 1 行を未決の一覧にそのまま足す（題・決める時・仮の答えを 1 字も変えない。人には聞き直さない。使い始める前の確かめが、この問いが決まるまで止める。新しい「止める」未決は立てない）` };
  });
}
/** その未決が、答える人が自分で「使い始める前までに決める」と答えた残りの行か（題・決める時・仮の答えの頭が道具の文のまま）。 */
export function splitRestSelfDeferred(model, verified, issue) {
  return splitRestActive(model, verified).some(entry => entry.row === issue && entry.person === issue.answerer?.name && String(issue.when ?? '').trim() === SPLIT_REST_WHEN
    && recommendationCell(issue).startsWith(`${entry.split.rest.provisional}${SPLIT_REST_UNTIL}`));
}
/** その残りの行の「決まるまでの扱い」を、答える人が自分で選んだか（「（それまでは、…）」まで入った候補の文で答えた）。 */
export const splitRestHandlingChosen = (model, verified, issue) => splitRestSelfDeferred(model, verified, issue)
  && splitRestActive(model, verified).some(entry => entry.row === issue && humanSentences(entry.said).some(sentence => looseWords(sentence) === looseWords(splitRestSentence(entry.split))));
/** 残りの行が未決の一覧に無い答え（道具が展開した組だけ。承認を止める。残りが消えないように）。 */
export function splitRestMissing(model, verified = []) {
  if (!hasHeavyProvenance(model)) return [];
  return splitRestActive(model, verified).filter(entry => !entry.row).map(entry => ({ id: entry.issue.id, document: entry.issue.document, line: entry.issue.line,
    detail: `${entry.issue.id} に${entry.person}が「${entry.said}」と答えたのに、残りの問い「${entry.title}」の行が、未決の一覧に無い（AI が、requirements reflect の案内の 1 行を、1 字も変えずに未決の一覧に足す。人には聞き直さない）` }));
}
/** 期限の関門が見る残り: 「片方は後で」の答えの後に、残りの問い（同じ題）への、画面の決まった答えが無い物。行を消しても外れない。 */
export function splitRestDue(model, verified = [], whens = []) {
  if (!whens.includes(SPLIT_REST_WHEN)) return [];
  return splitRestActive(model, verified).flatMap(entry => {
    // 残りの行の「決める人」の列は、書き換えても「後で決めてよいか」を聞き直さないので、関門を外す人に数えない。
    const names = [entry.person, entry.row?.answerer?.name ?? null, textOf(entry.issue.decider)];
    const settled = model.answers.some(answer => insideSections(answer, verified) && !isImportedMarkRow(answer) && !blank(answer.answer) && titleKey(answeredTitle(answer)) === titleKey(entry.title)
      && placeOrder(entry.answer, answer) < 0 && !UNDECIDED_ANSWER.test(answer.answer) && !parseDeferAnswer(answer.answer) && names.includes(textOf(answer.answeredBy)));
    const at = entry.row ?? entry.issue;
    return settled ? [] : [{ id: at.id, title: entry.title, when: SPLIT_REST_WHEN, decider: textOf(entry.row?.decider) ?? textOf(entry.issue.decider), person: entry.person,
      row: !entry.row ? 'missing' : isOpenIssue(entry.row) ? 'open' : 'closed', document: at.document, line: at.line }];
  });
}
