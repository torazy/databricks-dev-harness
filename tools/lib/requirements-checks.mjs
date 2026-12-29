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
import { BRIEF_CHOICE_SOURCE_MARK, HEAVY_NON_FUNCTIONAL_ASPECTS, NON_FUNCTIONAL_ASPECTS, isAiAdded, isFunctionalRequirement, isOpenIssue, isToolRaisedHeavyIssue, issueLinks, issueUnits, issueWeight, requirementKind, rowWeight, unitsOf } from './requirements-weight.mjs';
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
// 問い（未決・例）の答える人。
const questionAnswerer = (model, questionId) => (model.issues.find(issue => issue.id === questionId) ?? model.examples.find(example => example.id === questionId))?.answerer?.name ?? null;

/**
 * 行の出どころの「画面の答え <書き出しの印> <問いの ID>」ごとに、照合の通った取り込みの節の、その書き出しの印と問いの ID の
 * 決まった答えの行を探し、人の ○ と同じに数えるかを返す（画面の答えから書いた行）。数えるのは、答えた人がその問いの答える人で、
 * 行の文（markRowText）が答えの文と NFKC と空白の詰めの後で全体が一致する時だけ。
 * @returns {{ exportSha: string, questionId: string, answer: object, person: string|null, answererMatches: boolean, textMatches: boolean, counts: boolean }[]}
 */
export function screenAnswerRows(model, definition, verified = []) {
  const references = screenAnswerReferences(definition?.source);
  if (!references.length) return [];
  const answers = screenDecidedAnswers(model, verified).filter(answer => !NOT_ASKED.test(answer.answer));
  const found = [];
  for (const reference of references) {
    const answerer = questionAnswerer(model, reference.questionId);
    for (const answer of answers) {
      if (answer.id !== reference.questionId || textOf(answer.columns[EXPORT_COLUMN]) !== reference.exportSha) continue;
      const person = textOf(answer.answeredBy);
      const answerText = screenAnswerText(answer);
      const answererMatches = person !== null && answerer !== null && person === answerer;
      const textMatches = answerText !== null && comparable(answerText) === comparable(markRowText(definition));
      found.push({ ...reference, answer, person, answererMatches, textMatches, counts: answererMatches && textMatches });
    }
  }
  return found;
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
      ...(mark === '？' ? { named: namedAnswerers(unsureNote(answer), answererNames, person) } : {}) });
  }
  for (const definition of Object.values(model.definitions)) {
    if (!['REQ', 'BR', 'NF'].includes(definition.kind)) continue;
    for (const row of screenAnswerRows(model, definition, verified)) {
      if (!row.counts) continue;
      add(definition.id, { person: row.person, mark: '○', exportSha: row.exportSha, document: row.answer.document, line: row.answer.line, via: 'answer', fingerprinted: false, current: true, against: false, resolved: false });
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
// 承認の列から来る重さ（blocks-start）を除くと軽い未決か（止めるにした軽い未決の数）。道具が重い問いとして立てた未決
// （重い非機能の観点の行が指す未決・骨子の未決・重い依頼の問い。isToolRaisedHeavyIssue）は、止めを AI が増やした物ではないので数えない。
// 重さ（issueWeight）と止める・止めないの判定は変えない。
const lightApartFromStop = (model, issueId) => !issueWeight(model, issueId).reasons.some(reason => reason !== 'blocks-start')
  && !isToolRaisedHeavyIssue(model, model.issues.find(row => row.id === issueId));
export const isDeferredHeavyIssue =(model, issue) => isOpenIssue(issue) && !decidedBeforeBuild(issue) && issue.approval.stops === false && issueWeight(model, issue.id).heavy;
/**
 * 後で決めてよいことを、その未決に答える人が画面で確かめたか（screenMarkState の印のうち、答える人の、指紋のある今の文
 * （決める時と題）に合う ○ があり、今の文に合う × ？ が残っていない）。markState は照合の通った節だけで集めた物を渡す。
 */
export function deferralConfirmed(markState, issue) {
  const people = (markState.get(issue.id)?.people ?? []).filter(entry => entry.via === 'mark' && entry.fingerprinted && entry.current);
  const answerer = issue.answerer?.name ?? null;
  return answerer !== null && people.some(entry => entry.mark === '○' && entry.person === answerer) && !people.some(entry => entry.mark !== '○');
}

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

  // 8. 回答の記録の答えの反映（範囲は先頭のコメント）。
  for (const answer of model.answers) {
    if (blank(answer.answer) || /^AI/.test(answer.answeredBy ?? '') || UNDECIDED_ANSWER.test(answer.answer)) continue;
    // 後で決める重い未決への印（「決めてよい」の ○ × ？）は問いの答えでない（反映は下の 8-3 で見る）。
    if (isImportedMarkRow(answer) && kindOf(answer.id) === 'ISS') continue;
    const issueIds = [...new Set([...answer.issues, ...(kindOf(answer.id) === 'ISS' ? [answer.id] : [])])].sort(compareIds);
    // 場所は直す側の行（未決・例の行）を指し、答えの行は文に添える（文書と行を組にする）。
    const answerAt = `（回答の記録 ${answer.document} の ${answer.line} 行目の答え）`;
    for (const issueId of issueIds) {
      const issue = issueById.get(issueId);
      if (issue && isOpenIssue(issue)) fail('answer-not-reflected', issue.document, issue.line, answer.id, `${answer.id} の決まった答え${answerAt}があるのに、未決 ${issueId} が開いたまま（状態: ${issue.status ?? '—'}）`);
    }
    const exampleIds = new Set(kindOf(answer.id) === 'EX' ? [answer.id] : []);
    for (const [column, value] of Object.entries(answer.columns)) {
      if (column === 'ID') continue;
      for (const reference of parseRelationCell(value, ['EX'])) exampleIds.add(reference.id);
    }
    for (const exampleId of [...exampleIds].sort(compareIds)) {
      const example = model.examples.find(row => row.id === exampleId);
      if (example && !example.answer.answered) fail('answer-not-reflected', example.document, example.line, answer.id, `${answer.id} の決まった答え${answerAt}があるのに、例 ${exampleId} の人の答えが空のまま`);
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
        fail('answer-not-reflected', issue.document, issue.line, id, `${where(mark)}（「${issue.when ?? '—'}に決めてよい」に${mark.mark === '×' ? '違う' : '分からない'}）があるのに、${id} の決める時が作る前に直っていない（決める時: ${issue.when ?? '—'}）`);
      }
      continue;
    }
    // 合意を求めるのは、行を確かめた時（今の文に合う ○ があり、今の文に合う × ？ が解けている）だけ。
    if (row.confirmed && definition.status !== AGREED) {
      const first = marks.find(entry => entry.current && entry.mark === '○') ?? row.people.find(entry => entry.current && entry.mark === '○');
      fail('answer-not-reflected', definition.document, definition.line, id, `${where(first)}があるのに、${id} の状態が合意でない（状態: ${definition.status ?? '—'}）`);
    }
    for (const mark of marks) {
      if (mark.mark === '○' || mark.resolved) continue;
      // × と ？ を受けた開いた未決は、その書き出しの印（画面の印 <12 桁>）を行のどこかに持つ物だけを数える
      // （取り込みの前から結んでいた未決では、印を正本に反映したことにならない）。
      const marked = requirementIssues(model, id).filter(issue => isOpenIssue(issue) && issueHasScreenMark(issue, mark.exportSha));
      if (marked.length) continue;
      // × の「文を直す」道: 行の文を直し（指紋のある印は今の文に合わない）、出どころにその書き出しの印を書き、状態が合意でない。
      const rewritten = (!mark.fingerprinted || !mark.current) && screenMarkReferences(definition.source).includes(mark.exportSha) && definition.status !== AGREED;
      if (mark.mark === '×' && !CLOSED_ROW.test(definition.status ?? '') && !rewritten) {
        fail('answer-not-reflected', definition.document, definition.line, id, `${where(mark)}があるのに、${id} が不採用・取り下げでなく、${id} に結ぶ開いた未決で「画面の印 ${mark.exportSha}」を持つ物も、文を直して出どころに「画面の印 ${mark.exportSha}」を書いた合意でない行でもない（状態: ${definition.status ?? '—'}）`);
      } else if (mark.mark === '？') {
        fail('answer-not-reflected', definition.document, definition.line, id, `${where(mark)}があるのに、${id} に結び「画面の印 ${mark.exportSha}」を持つ開いた未決が無い（閉じた未決なら、答える人の画面の決まった答えが要る）`);
      }
    }
  }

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
  notices.sort(compareEntries(CHECK_NOTICE_CODES));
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
    const place = { document: entry.document, start: section.start, end: section.end };
    recorded.push(place);
    if (section.sha256 !== entry.sectionSha256) { fail('answer-import-changed', entry.document, section.start, null, `取り込みの節「${entry.heading}」が、取り込んだ時から書き換えられている（回答の記録は道具が足すだけで、書き換えない）`); continue; }
    verified.push(place);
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
  errors.sort(compareEntries(ANSWER_IMPORT_ERROR_CODES));
  return { errors, verified, sections: recorded };
}

// 回答の記録の行が、節の一覧（{ document, start, end }）のどれかの中にあるか。
const insideSections = (answer, list) => list.some(section => section.document === answer.document && answer.line >= section.start && answer.line <= section.end);

/**
 * 照合の通った画面からの取り込みの節（checkAnswerImports の verified）にある、決まった答えの行
 * （答えが空でなく、未定・分からない・未確認を含まない）。heavy-answer-not-from-screen と承認の止め（approvalBlockers）が使う。
 * @returns {import('./requirements-model.mjs').AnswerRecord[]}
 */
export function screenDecidedAnswers(model, verified = []) {
  // 印の行（前提の行と、後で決める重い未決の「決めてよい」の ○ × ？）は問いの答えに数えない（○ で問いを閉じない）。
  return model.answers.filter(answer => insideSections(answer, verified) && !isImportedMarkRow(answer) && !blank(answer.answer) && !UNDECIDED_ANSWER.test(answer.answer));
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
//                       （会話・依頼から書いた人の答えは数えない）
//   laterUnconfirmed    後で決める重い未決（isDeferredHeavyIssue）で、答える人の照合の通った「〈ID〉は〈決める時〉に決めてよい」の
//                       ○（決める時と題の文の指紋に合う物）が無い物
// 止めない（数と中身を出す）: lightUnconfirmed  AI が足した軽い行で状態が合意でない物と、AI が足した軽い例で人の答えが無い物。
//   lightStopping  stopping のうち、承認の列から来る重さを除くと軽い未決（道具が重い問いとして立てた未決は数えない）。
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
      if (HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect) && (concrete || notApplicable) && isAiAdded(cell(SOURCE_COLUMN)) && cell('状態') !== AGREED) {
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
export function approvalBlockers({ model, verified = [], unit } = {}) {
  if (!model || !model.definitions) throw new TypeError('approvalBlockers の model は parseRequirementSet の結果です。');
  if (!model.units.some(entry => entry.name === unit)) throw new RangeError(`まとまり「${String(unit)}」が正本の組に無い。`);
  const entry = (row, detail) => ({ id: row.id, document: row.document ?? null, line: row.line ?? null, detail });
  const reaches = issue => { const units = issueUnits(model, issue.id); return !units.length || units.includes(unit); };
  // どのまとまりにも結ばない行（上流の要求への参照が無い共有の正本の行）は、未決と同じく全部のまとまりに及ぶとして数える。
  const inUnit = id => { const units = unitsOf(model, id); return !units.length || units.includes(unit); };
  const answeredOnScreen = screenAnswerLookup(model, verified);
  // 重い行の印は、照合の通った節の印だけで数える（点検の heavy-mark-not-from-screen と同じ screenMarkState）。
  const markState = screenMarkState(model, { verified, accept: answer => insideSections(answer, verified) });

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
      if (issue.approval.stops === false && !deferralConfirmed(markState, issue)) {
        laterUnconfirmed.push(entry(issue, `後で決める重い問い（決める時: ${issue.when ?? '—'}）で、${issue.answerer.name ?? '答える人'} が画面で「${issue.when ?? '—'}に決めてよい」と確かめていない`));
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
      if (!confirmedIn(markState, definition.id)) unmarkedHeavy.push(entry(definition, `AI が足した重い行で、照合の通った画面の印 ○（今の文に合い、× ？ が残っていない物）が無い（状態: ${definition.status ?? '—'}）`));
    } else if (definition.status !== AGREED) lightUnconfirmed.push(definition.id);
  }
  for (const example of model.examples) {
    if (!inUnit(example.id)) continue;
    if (rowWeight(model, example.id).heavy) {
      if (!answeredOnScreen(example.id, example.answerer.name)) unmarkedHeavy.push(entry(example, `重い例で、画面からの ${example.answerer.name ?? '答える人'} の決まった答えが無い（会話・依頼から書いた答えは数えない）`));
    } else if (isAiAdded(example.columns[SOURCE_COLUMN]) && !(example.answer.answered && decidedText(example.answer.text))) lightUnconfirmed.push(example.id);
  }
  const byId = (a, b) => compareIds(a.id, b.id);
  for (const list of [stopping, unreadable, heavyWithoutScreen, unmarkedHeavy, laterUnconfirmed]) list.sort(byId);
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
  return {
    screenTransitionsMissing, emptyScope,
    unit, stopping, unreadable, heavyWithoutScreen, unmarkedHeavy, laterUnconfirmed, lightUnconfirmed, lightStopping,
    templateRows, uncoveredAspects, heavyAspectProvisional, answererMissing,
    canApprove: !stopping.length && !unreadable.length && !heavyWithoutScreen.length && !unmarkedHeavy.length && !laterUnconfirmed.length
      && !templateRows.length && !uncoveredAspects.length && !heavyAspectProvisional.length && !answererMissing.length && !screenTransitionsMissing.length && !emptyScope.length,
  };
}

// ---- 収束の知らせ（止めない。正本の組の点検 checkRequirementSet と点検の結果に足す） ----
//   ask-answerer-mismatch  照合の通った画面の答えが「ほかの人に聞く: X」（問いごとに最も新しい物）なのに、その開いた問い（未決・
//                          人の答えの無い例）の答える人が X でない（答える人を変えた時。答える人を変えたら、答える人の列の括弧に元の答えを書く）
//   light-issue-stopping   軽い未決（issueWeight が重くない）で、承認の列が止める物（止めるにした軽い未決。止めを増やすのは AI の判断で、
//                          緩めではないので失敗にしない）。道具が重い問いとして立てた未決（重い非機能の観点の行が指す未決・骨子の未決・
//                          重い依頼の問い）は出さない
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
    notices.push({ code: 'ask-answerer-mismatch', document: question.document, line: question.line, id,
      detail: `回答の記録 ${answer.document} の ${answer.line} 行目で ${answer.answeredBy ?? '—'} が「${ASK_PREFIX}: ${who}」と答えたのに、${id} の答える人が「${question.answerer?.name ?? '—'}」（答える人を ${who} に変え、括弧に元の答えを書く。例: ${who}（${answer.answeredBy ?? '—'}が書き出し ${textOf(answer.columns[EXPORT_COLUMN]) ?? '—'} で「${ASK_PREFIX}」））` });
  }
  for (const issue of model.issues) {
    if (!isOpenIssue(issue) || issue.approval.stops !== true || !lightApartFromStop(model, issue.id)) continue;
    notices.push({ code: 'light-issue-stopping', document: issue.document, line: issue.line, id: issue.id,
      detail: `軽い未決で、承認の列が「${issue.approval.text}」（止めるのは、道具が重いと判定する物か、答えた人が作る前に決めたいと書いた物だけ）` });
  }
  return notices;
}
