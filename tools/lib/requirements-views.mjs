// 形 3 の要件の正本の組から、人と AI が読む表示（表示/ の下の md・HTML・SVG・JSON）を作り、正本と表示の一致を点検する。
// renderRequirementViews は純粋な関数（ファイルを読まない・書かない。日時・乱数・localeCompare・toLocaleString を使わない）。
// 同じ正本からは、入力の並びによらず、バイト単位で同じ表示を返す。改行は LF、ファイルの末尾に改行を 1 つ。
// md の表示は正本のセルを切り詰めない（表のセルの | と改行だけを逃がす）。
// HTML は外の資源を読まない（CSP の meta を入れ、絵は SVG をそのまま埋める）。埋める絵には assertSafeSvg を当て、
// 外への参照か script を含む絵が 1 枚でもあれば例外にして、表示を作らない。
//
// 作る物（キーは 表示/ からの相対パス）:
//   回答用紙-<呼び名>.md        答える人ごと（目的と範囲の文書の答える人の表）。回答の画面の入力と控え
//   回答-<呼び名>.html          回答の画面（答える人ごと。雛形は requirements-answer-page.html）
//   承認の1枚-<まとまり>.md・.html  まとまりごと（HTML は script を持たない静的な頁）
//   要求一覧.md・追跡表.md・前提の台帳.md・点検の結果.md
//   取り出し-<まとまり>.md      まとまりの文書の全文と、共有の正本のうち関係をたどった行
//   図/<name>.svg               renderRequirementFigures の全部
//   作った記録.json             答える人ごとの版・候補の付け直し・伏せた行（日時は入れない）
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  screenFlowState,
  ANSWER_IMPORT_ERROR_CODES, ANSWER_IMPORT_RECORD_NAME, ANSWER_IMPORT_RECORD_SCHEMA_VERSION, CHECK_ERROR_CODES, WORDS_LINK_ERROR_CODE, NEW_ANSWERER_ERROR_CODE, ANSWER_TITLE_ERROR_CODE, APPROVAL_STOPPING_CHECK_CODES, ANSWERED_VALUE_NOTICE_CODE, approvalStopLine, CHECK_NOTICE_CODES, IMPORT_INTEGRITY_CODES, acceptancePending, answerImportSections, answerScreenHolds, approvalBlockers,
  approvalUnreadable, checkAnswerImports, checkRequirements, CONVERGENCE_NOTICE_CODES, convergenceNotices, SCOPE_GAP_NOTICE_CODES, SCOPE_GAP_STEPS, scopeGapNotices, askedNow, decidedBeforeBuild, deferralConfirmed, deferralHandling, deferralState, splitRestHandlingChosen, unprovenHeavyRows, deferralRowText, screenDeferrals,
  exportPeople, handedBackRows, isDeferredHeavyIssue, isHollowHeavyRow, leftOutWords, rewordedWords, MARK_WAIT_NOTICE_CODE, markPasses, markRowText, markedIssuesOf, parseAnswerImportRecord, PROVENANCE_MARK_ERROR_CODE, requesterOf, waitingAnswerers, waitingAnswererLine, NEW_ANSWERER_WAIT_NOTICE_CODE, rowAssignees, rowAudience, screenAnswerLookup, screenAnswerRows, screenMarkState, screenSentenceRows,
} from './requirements-checks.mjs';
import { assertSafeSvg, escapeXml, renderRequirementFigures, safeFileBase } from './requirements-figures.mjs';
import { atomicWrite } from './shared.mjs';
import { DESIGN_SET_ERROR_CODES, designIndex, designSetErrors, readDesignSources, testRefsFromSpecs } from './design-documents.mjs';
import { PREPARING_REQUEST, SCREEN_TRANSITIONS_REQUEST, SCREEN_TRANSITIONS_STEP, requirementsNextSteps } from './requirements-next-steps.mjs';
import { VIEW_DIRECTORY_NAME, compareCodePoints, compareIds, parseRelationCell, parseRequirementSet, parseRespondent, readRequirementSources } from './requirements-model.mjs';
import { MIGRATION_SOURCE_PREFIX, intakeAspectTitlePrefix, isBriefAmendTitle, markedParts, shownQuestionTitle, isAiAdded, isMigrationSource, isOpenIssue, isRequestRaisedIssue, issueUnits, issueWeight, rowWeight, unitsOf } from './requirements-weight.mjs';

// 回答の画面 1 枚の上限と目安の式。目安の分 = 字数 ÷ 字/分 ＋ （問い ＋ 絵の問）× 問い 1 件の分 ＋ 絵の枚数 × 絵 1 枚の分。
// 絵の問は、絵が 1 枚以上ある時の「絵のとおりに仕事が進むか」の 1 問。字数は回答用紙の md のうち、今回の問いの部分（「次に聞くこと」の見出しより前）の文字（符号位置）の数。
export const ANSWER_SHEET_LIMITS = Object.freeze({ questions: 10, minutes: 30, charsPerMinute: 400, minutesPerQuestion: 1.5, minutesPerFigure: 1 });
// 取り出しで、まとまりの ID から関係をたどる深さ（例: 要求 → それを指す機能 → その機能を指す画面 で 2）。
export const SCOPE_DEPTH = 2;
// たどった先として入れるが、そこからは広げない種類（多くの行に結ぶので、広げると関係の無い行まで入る）。
const SCOPE_LEAF_KINDS = Object.freeze(['ISS', 'G', 'Q', 'DATA']);
// 正本と表示が違う時の失敗の code と、回答の画面の量の知らせの code（点検の 9 行目と、知らせの 3 つ目）。
export const VIEW_ERROR_CODE = 'views-differ';
export const VIEW_NOTICE_CODE = 'answer-sheet-size';
// 承認した取り出しが承認の後に変わった（要確認）の失敗の code。requirements check のコマンドが、案件の work/approvals の受領証を
// 読んで足す（requirements-approval.mjs の approvalScopeErrors）。表示/ と 点検の結果.md には入れない（表示が work/approvals に左右されない）。
export const APPROVAL_SCOPE_ERROR_CODE = 'approval-scope-changed';
// 正本の組の点検（checkRequirementSet と、requirements check のコマンドが足す承認の要確認）が返す code の全部。
// 承認を止める物（AI が足した重い行・重い未決・重い例・後で決めてよいかの確かめ）が、どの人の回答の画面にも出ていない。
export const UNSEEN_STOP_ERROR_CODE = 'stopping-row-unseen';
export const SET_CHECK_ERROR_CODES = Object.freeze([...CHECK_ERROR_CODES, VIEW_ERROR_CODE, ...ANSWER_IMPORT_ERROR_CODES, APPROVAL_SCOPE_ERROR_CODE, ...DESIGN_SET_ERROR_CODES, UNSEEN_STOP_ERROR_CODE, WORDS_LINK_ERROR_CODE, NEW_ANSWERER_ERROR_CODE, ANSWER_TITLE_ERROR_CODE, PROVENANCE_MARK_ERROR_CODE]);
export const SET_CHECK_NOTICE_CODES = Object.freeze([...CHECK_NOTICE_CODES, ANSWERED_VALUE_NOTICE_CODE, MARK_WAIT_NOTICE_CODE, NEW_ANSWERER_WAIT_NOTICE_CODE, ...CONVERGENCE_NOTICE_CODES, ...SCOPE_GAP_NOTICE_CODES, VIEW_NOTICE_CODE]);
export const VIEW_RECORD_NAME = '作った記録.json';
const RECORD_SCHEMA_VERSION = 1;
// 候補の記号は正本では A〜Z（26 個まで）なので、付け直しの記号も 26 個を置く（落とさない）。
const KANA = Object.freeze([
  'ア', 'イ', 'ウ', 'エ', 'オ', 'カ', 'キ', 'ク', 'ケ', 'コ', 'サ', 'シ', 'ス', 'セ', 'ソ',
  'タ', 'チ', 'ツ', 'テ', 'ト', 'ナ', 'ニ', 'ヌ', 'ネ', 'ノ', 'ハ',
]);
const HIDDEN_TEXT = '答えの後に書きます';
// 回答の画面の「図で全体を見る」の節（その人の「絵で確かめる」に出ていない図。答えなくてよい）と、伏せた行の文を含む図の代わりに出す文。
export const REFERENCE_FIGURES_TITLE = '図で全体を見る（答えなくてよい）';
// 承認の 1 枚の絵の節の説明（絵は AI の案で、見ても承認にならない）。
export const APPROVAL_FIGURE_NOTE = '絵は、正本の表から道具が描いた AI の案です。理解のための物で、絵を見ても承認にはなりません。違う所や、足りない画面・操作は、回答の画面の補足の欄か会話で伝えてください。';
// 図の中の文の替え。参考の図（図で全体を見る）と、まだ承認できない間の承認の 1 枚の絵は、図ごと隠さずに必ず絵として出し、
// その人にまだ伏せている行の文を写したセルの文だけを FIGURE_REDACTED_TEXT に替える。
// 伏せは、答える前に AI の案を読んで答えが引きずられる事を減らす工夫で、秘密を守る仕組みではない。
// （正本と 表示/図/ のファイルには元の文がある。図が見えない人を出さない事を先にする。）
// 替える決まり（figureTextMatcher。比べる前に、セルも伏せた文も名前も、空白と記号を除く）:
//   1. 見えている（伏せていない）行の名前と同じ文は、替えない。
//   2. 伏せた文（2 字以上）と同じ文は、替える。
//   3. 伏せた文と同じ文字の連なりが FIGURE_MATCH_MIN 字以上あり、その連なりから、見えている行の名前（VISIBLE_NAME_MIN 字以上）の字を
//      除いた残りが FIGURE_REST_MIN 字以上ある時は、替える。
//   4. これ以外は替えない。
// 限界（拾えない物として受け入れる形）: 言い換えた文、8 字に満たない写し（同じ文でない物）、伏せた文を 8 字に満たない切れ端にして
// 複数のセルに分けた文、見えている行の名前とその前後の合わせて 2 字までの一致。凡例の未決の題（その人に聞く問いそのもの）には当てない。
// 画面の絵で道具が「・」で切って写す部品（絞り込み・ボタン・入力・表）は、切る前の正本のセル全体を先に当て、当たれば部品を
// FIGURE_REDACTED_TEXT 1 つにする（当たらなければ、切った 1 つずつを上の 1〜4 で当てる）。
// 切る前のセル全体に当てる決まり（返す関数の whole）は「同じ文」だけ: 1 と 2 に加えて、FIGURE_SHORT_MIN 字以上の伏せた文を丸ごと含む時に
// 替える。3（8 字の連なり）は当てない（ボタンの並びや表の見出しは、記号を除くと項目をまたいで 8 字が伏せた文と続くだけで当たり、
// 部品が丸ごと読めなくなるため。連なりは、切った 1 つずつにだけ当てる）。
// まだ承認できない承認の 1 枚の md は、替えた絵を 表示/図/承認前-<まとまり>-<絵の名前> に書いて指す（表示/図/<絵の名前> は替えない）。
export const FIGURE_REDACTED_TEXT = '（答えの後に出ます）';
export const FIGURE_REDACTED_NOTE = '「（答えの後に出ます）」の所は、「答えてほしいこと」に答えて AI が取り込んだ後の画面で見られます';
// まだ承認できない承認の 1 枚の、セルの文を替えた絵のファイルの名前の頭（表示/図/ の下。後ろに <まとまり>-<絵の名前>）。
export const APPROVAL_REDACTED_PREFIX = '承認前-';
const FIGURE_MATCH_MIN = 8;
const FIGURE_REST_MIN = 3;
const FIGURE_SHORT_MIN = 6;
const VISIBLE_NAME_MIN = 4;
const squeezeText = text => String(text ?? '').replace(/[\s\p{P}\p{S}]+/gu, '');
/**
 * 図に写す文が、伏せた文に当たるかを見る関数を作る（純粋な関数）。返す関数は、当たった伏せた文（元の文字）か null を返す。
 * 返す関数の whole は、「・」で切って写す部品の、切る前のセル全体に当てる決まり（同じ文か、6 字以上の伏せた文を丸ごと含む時だけ当たる）。
 * @param {string[]} hiddenTexts  その人に伏せている文
 * @param {string[]} [visibleNames]  その人に伏せていない行の名前
 * @returns {((cell: string) => string|null) & { whole: (cell: string) => string|null }}
 */
export function figureTextMatcher(hiddenTexts, visibleNames = []) {
  const hidden = [];
  for (const raw of hiddenTexts ?? []) {
    const text = squeezeText(raw);
    if ([...text].length >= 2 && !hidden.some(entry => entry.text === text)) hidden.push({ raw: String(raw), text, long: [...text].length >= FIGURE_MATCH_MIN, short: [...text].length >= FIGURE_SHORT_MIN });
  }
  if (!hidden.length) return Object.assign(() => null, { whole: () => null });
  const names = new Set((visibleNames ?? []).map(squeezeText).filter(Boolean));
  const longNames = [...names].filter(name => [...name].length >= VISIBLE_NAME_MIN).sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  const long = hidden.filter(entry => entry.long);
  const cache = new Map();
  const find = cellText => {
    const cell = squeezeText(cellText);
    if (!cell || names.has(cell)) return null;
    const same = hidden.find(entry => entry.text === cell);
    if (same) return same.raw;
    const letters = [...cell];
    for (const entry of long) {
      for (let index = 0; index + FIGURE_MATCH_MIN <= letters.length; index += 1) {
        if (!entry.text.includes(letters.slice(index, index + FIGURE_MATCH_MIN).join(''))) continue;
        let length = FIGURE_MATCH_MIN;
        while (index + length < letters.length && entry.text.includes(letters.slice(index, index + length + 1).join(''))) length += 1;
        let rest = letters.slice(index, index + length).join('');
        for (const name of longNames) rest = rest.split(name).join('');
        if ([...rest].length >= FIGURE_REST_MIN) return entry.raw;
      }
    }
    return null;
  };
  // 切る前のセル全体: 同じ文か、FIGURE_SHORT_MIN 字以上の伏せた文を丸ごと含む時だけ（8 字の連なりは見ない）。
  const findWhole = cellText => {
    const cell = squeezeText(cellText);
    if (!cell || names.has(cell)) return null;
    return (hidden.find(entry => entry.text === cell) ?? hidden.find(entry => entry.short && cell.includes(entry.text)))?.raw ?? null;
  };
  const match = cellText => {
    const key = String(cellText ?? '');
    if (!cache.has(key)) cache.set(key, find(key));
    return cache.get(key);
  };
  return Object.assign(match, { whole: findWhole });
}
// 図の一覧（list）を、match に当たるセルの文だけを替えた絵にする。当たるセルが 1 つも無ければ描き直さない（同じ絵を返す）。
// redraw は、redact（と、切る前のセル全体に当てる redactWhole）を渡して全部の絵を描き直す関数。replaced は替えたセルの元の文と、
// 当たった伏せた文（頁・データには入れない）。
function redactFigures(list, match, redraw) {
  // 「・」で切って写す部品は、切る前のセル全体（wholeTexts）も見る（道具が切った 1 つずつは短くて当たらない事がある）。
  // 全体には match.whole（同じ文の決まりだけ）を当て、8 字の連なりは切った 1 つずつ（sourceTexts）にだけ当てる。
  const hit = figure => {
    const legend = new Set(figure.legendTexts ?? []);
    return (figure.sourceTexts ?? []).some(text => !legend.has(text) && match(text) !== null) || (figure.wholeTexts ?? []).some(text => !legend.has(text) && match.whole(text) !== null);
  };
  if (typeof redraw !== 'function' || !list.some(hit)) return list.map(figure => ({ figure, replaced: [] }));
  const replace = find => text => (find(text) === null ? text : FIGURE_REDACTED_TEXT);
  const drawn = new Map(redraw(replace(match), replace(match.whole)).map(figure => [figure.name, figure]));
  return list.map(figure => {
    const again = drawn.get(figure.name);
    return again && again.redactedTexts?.length ? { figure: again, replaced: again.redactedTexts.map(cell => ({ cell, hidden: match(cell) ?? match.whole(cell) })) } : { figure, replaced: [] };
  });
}
// その人に伏せていない行の名前（図の箱や一覧に出る画面・機能などの名前）。
const visibleNamesOf = (model, hiddenIds) => { const hidden = new Set(hiddenIds); return Object.values(model.definitions).filter(definition => !hidden.has(definition.id) && textOf(definition.name) !== null).map(definition => definition.name); };
// 伏せた行（定義の ID）の文: 名前と、非機能の値。非機能の行の名前は雛形が持つ観点の名前（AI の案ではない）なので入れず、
// 値だけを見る。「あり」のような 6 字に満たない値は、それだけでは伏せた中身と見分けられないので入れない。
// 要求の文書の本文は入れない（本文は文書 1 件の全部で、その人に伏せていない行の文も含むので、重なりで比べると関係の無い図まで伏せる。
// 本文の中の伏せた行は、その行の名前として比べる）。
function hiddenRowTexts(model, ids) {
  const texts = [];
  for (const id of ids) {
    const definition = model.definitions[id];
    if (!definition) continue;
    if (definition.kind === 'NF') {
      const value = definition.columns?.['値'];
      if (!blank(value) && [...squeezeText(value)].length >= FIGURE_SHORT_MIN) texts.push(value);
      continue;
    }
    texts.push(definition.name);
  }
  return texts.filter(text => textOf(text) !== null);
}
// 回答の画面の「AI が足したこと」の先頭に出す、その人の画面の答えから AI が書いた行（文が答えと一致せず、○ と数えない物）の見出し。
export const OWN_ROWS_LABEL = 'あなたの答えから書いた行';
// 人が画面に書いた 1 文を、そのまま行の文にした行の見出し（回答の画面と承認の 1 枚。行の横に、書いた全文を出す）。
export const OWN_WORDS_LABEL = '本人の言葉をそのまま使った行';
// 人が書いた 1 文をそのまま使い、その人の ○ と数えた行（ID の順）。person を渡すと、その人の文だけ。
function ownWordRows(model, verified, person = null) {
  return Object.values(model.definitions).filter(definition => ['REQ', 'BR', 'NF'].includes(definition.kind) && !CLOSED_ROW.test(definition.status ?? ''))
    .sort((a, b) => compareIds(a.id, b.id))
    .flatMap(definition => screenSentenceRows(model, definition, verified).filter(row => row.counts && (person === null || row.person === person))
      .map(row => ({ id: definition.id, text: row.sentence, person: row.person, place: row.place, full: row.full })));
}
/** 承認の 1 枚の、確かめる人が「分からない」とし、書いた本人に任せた行の見出し。 */
export const HANDED_BACK_LABEL = '確かめる人が「分からない」とし、書いた本人に任せた行';
// 承認の 1 枚の、人が書いた文のうち AI が行に入れなかった物の見出し。
export const LEFT_OUT_LABEL = '決まりに入れなかった、人の言葉';
// 承認の 1 枚の、人が書いた文のうち、AI が言い換えて行に入れた物の見出し（道具は意味を比べられないので、両方の文を並べて人が読む）。
export const REWORDED_LABEL = 'AI が言い換えて入れた、人の言葉';
/** 承認の 1 枚で、AI が問いの行だけに結んだ（決まりの行には入れなかった）、人が書いた文の見出し。 */
export const ON_QUESTIONS_LABEL = '問いに結んだ、人の言葉';
/** 承認の 1 枚の、製品全体の決まり（承認の受領証が一緒に固定する物。非機能の値・範囲・目標）の見出し。 */
export const PRODUCT_WIDE_LABEL = '製品全体の決まり';
// 承認の 1 枚の表で、行の ID の前に添える、何の行かの名前。
const ROW_KIND_LABELS = Object.freeze({ REQ: '要求', BR: '業務の決まり', NF: '製品全体の決まり', AC: '受入条件', G: '目標', FN: '機能', UI: '画面', DATA: 'データ', RP: '帳票', BT: '処理', IF: '外とのやり取り', ISS: '問い', EX: '例' });
const labelledId = id => `${ROW_KIND_LABELS[kindOf(id)] ?? ''} ${id}`.trim();
// 行の文の元が誰か（承認する人が、本人の答え・依頼の言葉・AI の案を見分ける）。
// unproven は、本人の答え・印 ○ と照らして合わなかった行の ID（出どころの列に書いただけの行を、本人の答えと言わない）。
const originLine = (people, definition, unproven) => {
  // 値の無い行には、元になる中身が無い。
  if (definition.kind === 'NF' && textOf(definition.columns?.['値']) === null) return '—';
  const text = originOf(people, definition, unproven), note = textOf(definition.columns?.['説明']);
  // 説明は AI が後から足せて、印の指紋にも入らない。答えた人・○ を付けた人が説明まで見たと読ませない。
  return note && note !== '—' ? `${text}。説明は AI の読み方で、誰も確かめていない` : text;
};
function originOf(people, definition, unproven) {
  const source = String(definition.source ?? '').trim();
  if (unproven.has(definition.id)) return 'AI の案（確かめていない）';
  // 誰の答え・印か（people: 照合の通った書き出しごとの、答えた人）。読めなければ「本人」。
  const personOf = kind => people.get(new RegExp(`画面の(?:${kind}) ([0-9a-f]{12})`).exec(source)?.[1]) ?? '本人';
  if (/画面の(?:答え|言葉)/.test(source)) return `${personOf('答え|言葉')}の答え`;
  if (isAiAdded(source)) return /画面の印/.test(source) && definition.status === CONFIRMED ? `AI の案（${personOf('印')}が ○）` : 'AI の案（確かめていない）';
  if (/骨子/.test(source)) return '骨子で選んだ答え';
  return /^依頼/.test(source) ? '依頼の言葉から（AI がまとめた文）' : source || '—';
}
// 受入条件の文の終わりの、結びの括弧（要求・決まり）を外す。
const acceptanceText = definition => `${String(definition.body ?? definition.name).replace(/(?:（(?:要求|決まり)[:：][^（）]*）)+$/, '').trim()}（${definition.id}）`;
// 回答の画面の「AI が足したこと」に出す、後で決める重い問いの印の行の見出し。
export const DEFERRAL_GROUP = '後で決めてよいかを確かめる重い問い';
// 承認の 1 枚の、後で決める重い問いの節（決める人・いつまでに・それまでの扱いと、本人が確かめたか）。
export const DEFERRED_SECTION_TITLE = '後で決める重い問い';
// 回答用紙の、人の出どころの重い行（依頼や答えから書いた重い決まりで、担当の人の ○ がまだ要る物）の見出し。AI が足した行の種類の見出しと分ける。
export const OWNER_CHECK_GROUP = 'あなたの確かめが要る決まり（依頼や答えから書いた、重い決まりです）';
// 回答の記録の行が、照合の通った取り込みの節のどれかの中にあるか。
// 前に回した人へ戻ってきた問い: この人が、照合の通った画面で、この問いに「ほかの人に聞く: X」と答えた事がある時の、X（最後の物）と、
// その後に、この人を名指しで「ほかの人に聞く」と答えた人（戻した人。いなければ null）。無ければ null。
const { ASK_PREFIX, UNKNOWN_ANSWER } = await import('./requirements-answer-words.mjs');
const PASSED_ANSWER = new RegExp(`^${UNKNOWN_ANSWER}（${ASK_PREFIX}: (.+)）$`);
function passedBefore(model, verified, issueId, person) {
  let passed = null;
  for (const answer of model.answers ?? []) {
    if (answer.id !== issueId || !verified.some(section => section.document === answer.document && answer.line >= section.start && answer.line <= section.end)) continue;
    const who = PASSED_ANSWER.exec(String(answer.answer ?? '').split('。補足: ')[0].trim())?.[1]?.trim();
    if (!who || who === '—') continue;
    if (answer.answeredBy === person) passed = { to: who, from: null };
    else if (passed && who === person) passed.from = answer.answeredBy ?? null;
  }
  return passed;
}
const insideVerified = (answer, verified) => verified.some(section => section.document === answer.document && answer.line >= section.start && answer.line <= section.end);
// これまでの答え: 照合の通った取り込みの節の、その問い（同じ ID・今の題のまま）への、ほかの人の最も後の答えのうち、「分からない」と
// 「ほかの人に聞く」だけ（補足も）。決まった答え・後で決めると答えた物・AI の見立ては出さない（引きずられないように）。1 人 1 行。
const { answeredSameTitle, parseDeferAnswer } = await import('./requirements-checks.mjs');
const ASK_FIRST_NOTE = '先に決めたい。';
function unknownBefore(model, verified, issue, person) {
  const latest = new Map();
  for (const answer of model.answers ?? []) {
    const text = String(answer.answer ?? '').trim(), who = String(answer.answeredBy ?? '').trim();
    if (answer.id !== issue.id || !insideVerified(answer, verified) || who === '' || who === person || EMPTY.test(text) || !answeredSameTitle(model, answer)) continue;
    latest.set(who, text);
  }
  const list = [];
  for (const [who, text] of latest) {
    const [chosen, ...notes] = text.split('。補足: ');
    const head = chosen.trim();
    if (!head.startsWith(UNKNOWN_ANSWER) || parseDeferAnswer(text)?.ok === true) continue;
    const asked = PASSED_ANSWER.exec(head)?.[1]?.trim();
    // 「分からない」→「よくない（先に決めたい）」→ 聞く相手、と選んだ答えは、補足の頭の「先に決めたい。」（回答の画面が書く）から読み、選んだとおりの言い方で出す。
    const written = notes.join('。補足: ').trim(), first = asked && asked !== '—' && written.startsWith(ASK_FIRST_NOTE);
    const passed = Boolean(asked && asked !== '—');
    list.push({ person: who, said: passed ? `${first ? '分からない（先に決めたい）→ ' : ''}ほかの人に聞く（${asked}）` : /先に決めたい/.test(head) ? '分からない（先に決めたい）' : '分からない',
      note: first ? written.slice(ASK_FIRST_NOTE.length).trim() : written, ...(passed ? { passed: true } : {}) });
  }
  return list;
}
// 出口の文（前に 1 人以上が「分からない」と答えた問いで、決める人の画面に出す）。戻せない問いでは、後で決める方だけ。
export const UNKNOWN_EXIT_DECIDE = '決まりが無い・誰も分からない時は、あなたが候補から選んで決めてよいです。';
export const UNKNOWN_EXIT_LATER = '後で決めるなら、「分からない」→「よい（後で決める）」を選びます。';
// 回答の画面と承認の 1 枚で、出どころが移行（「移行（第 N 回の M 行目）」）の行に出す言い方。回の番号と行の番号は業務の人に出さない。
// 言い換えるのは先頭の「移行（…）」の部分だけで、後ろ（画面の印を反映した時の「。画面の印 …」など）は残す。
export const MIGRATION_SOURCE_TEXT = '前の文書から AI が書き直した行';
const shownSource = source => (isMigrationSource(source) ? String(source).trim().replace(MIGRATION_SOURCE_PREFIX, MIGRATION_SOURCE_TEXT) : source);
const CONFIRMED = '合意';
const CLOSED_ROW = /^(?:不採用|取り下げ)/;
const EMPTY = /^(?:|—|-|–|―|未確定|なし|無し)$/;
const SHARED_EXCLUDED_PARTS = Object.freeze(['回答の記録', '変更']);
const AFTER_APPROVAL_HEADING = /^##\s+承認(?:した|の)後の変更/;
const readLibrary = name => readFileSync(join(dirname(fileURLToPath(import.meta.url)), name), 'utf8').replaceAll('\r\n', '\n');
const ANSWER_PAGE_TEMPLATE = readLibrary('requirements-answer-page.html');
/**
 * 回答の画面の中身（file の控えの画面と board の回答の頁で共有する JS と CSS）。改行は LF、末尾の改行は除く。
 * 控えの画面は、雛形の @@STYLE@@ と @@SCRIPT@@ にこの文字を差し込む（script の中では file の出す側の後ろ）。
 * board は script を別のファイル（自分の源の JS・CSS）として返し、JS の前か後に出す側（window.RequirementsAnswerAdapter）を置く。
 * 出す側の約束は requirements-answer-page.js の先頭のコメント。
 */
export const ANSWER_PAGE_ASSETS = Object.freeze({
  script: readLibrary('requirements-answer-page.js').replace(/\n+$/, ''),
  style: readLibrary('requirements-answer-page.css').replace(/\n+$/, ''),
});
// 共有の JS・CSS が inline の script・style の外へ出ないこと、雛形の差し込みの印を持たないことを確かめる（あれば画面を作らない）。
for (const [name, text, closing] of [['requirements-answer-page.js', ANSWER_PAGE_ASSETS.script, /<\/?script/i], ['requirements-answer-page.css', ANSWER_PAGE_ASSETS.style, /<\/?style/i]]) {
  if (closing.test(text) || text.includes('@@')) throw new Error(`${name} に script・style の札か雛形の差し込みの印（@@）がある。共有の部品には書かない。`);
}
const ANSWER_PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'";
const STATIC_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'";

const kindOf = id => id.slice(0, id.indexOf('-'));
const textOf = value => (value === undefined || value === null || String(value).trim() === '' ? null : String(value).trim());
const blank = value => { const text = textOf(value); return text === null || EMPTY.test(text); };
const uniqueSorted = (values, compare = compareCodePoints) => [...new Set(values)].sort(compare);
const characters = text => [...text].length;
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const round1 = value => Math.round(value * 10) / 10;
const finish = text => `${String(text).replaceAll('\r\n', '\n').replace(/\n+$/, '')}\n`;
const join_ = (values, separator = '、') => (values.length ? values.join(separator) : '—');

// ---- md と HTML の部品 ----

// 表のセル: | と改行だけを逃がす（切り詰めない）。
const cell = value => { const text = textOf(value); return text === null ? '—' : text.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\r?\n/g, ' '); };
const mdTable = (header, rows) => [`| ${header.map(cell).join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...rows.map(row => `| ${row.map(cell).join(' | ')} |`)].join('\n');

// 承認の 1 枚は、同じ組み立て（blocks）から md と HTML を作る。
// block: { h: 1|2|3, text } / { p: text } / { copied: 正本から写した md の文 } / { ul: text[] } / { table: { header, rows } } / { figure: RequirementFigure, n }
function blocksToMarkdown(blocks) {
  const parts = [];
  for (const block of blocks) {
    if (block.h) parts.push(`${'#'.repeat(block.h)} ${block.text}`);
    else if (block.p !== undefined) parts.push(block.p);
    else if (block.copied !== undefined) parts.push(block.copied);
    else if (block.ul) parts.push(block.ul.length ? block.ul.map(item => `- ${item}`).join('\n') : '- 無し');
    else if (block.table) parts.push(block.table.rows.length ? mdTable(block.table.header, block.table.rows.map(row => row.map(value => (isLink(value) ? mdLink(value) : value)))) : '- 無し');
    // file は、セルの文を替えた絵の置き場（まだ承認できない承認の 1 枚だけ）。無ければ 表示/図/ の絵。
    else if (block.figure) parts.push(`![絵 ${block.n}. ${block.figure.title}](図/${block.file ?? block.figure.name})`);
  }
  return finish(parts.join('\n\n'));
}
// 表のセルの文書へのリンク（{ href: 表示/ からの相対パス, text }）。md は <> で囲んだ宛先、HTML は <a>。
const isLink = value => value !== null && typeof value === 'object' && typeof value.href === 'string' && typeof value.text === 'string';
const mdLink = value => `[${value.text.replace(/[[\]]/g, '')}](<${value.href.replace(/[<>]/g, '')}>)`;
const html = value => escapeXml(value);
const inlineSvg = (figure, label) => {
  assertSafeSvg(figure.svg, label);
  return figure.svg.replace(/^<\?xml[^>]*\?>\s*/, '');
};
function blocksToHtml(title, blocks) {
  const body = [];
  for (const block of blocks) {
    if (block.h) body.push(`<h${block.h}>${html(block.text)}</h${block.h}>`);
    else if (block.p !== undefined) body.push(`<p>${html(block.p)}</p>`);
    else if (block.copied !== undefined) body.push(`<div class="copied">${html(block.copied)}</div>`);
    else if (block.ul) body.push(block.ul.length ? `<ul>${block.ul.map(item => `<li>${html(item)}</li>`).join('')}</ul>` : '<p>無し</p>');
    else if (block.table) {
      body.push(block.table.rows.length
        ? `<table><thead><tr>${block.table.header.map(name => `<th>${html(name)}</th>`).join('')}</tr></thead><tbody>${block.table.rows.map(row => `<tr>${row.map(value => `<td>${isLink(value) ? `<a href="${html(encodeURI(value.href))}">${html(value.text)}</a>` : html(textOf(value) ?? '—')}</td>`).join('')}</tr>`).join('')}</tbody></table>`
        : '<p>無し</p>');
    } else if (block.figure) {
      body.push(`<figure><figcaption>${html(`絵 ${block.n}. ${block.figure.title}`)}</figcaption>${inlineSvg(block.figure, `絵 ${block.figure.name}`)}</figure>`);
    }
  }
  return finish([
    '<!DOCTYPE html>', '<html lang="ja">', '<head>', '<meta charset="utf-8">', '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${STATIC_PAGE_CSP}">`, `<title>${html(title)}</title>`,
    '<style>body{margin:0 auto;max-width:1100px;padding:16px 20px;font-family:"Yu Gothic UI","Meiryo","Hiragino Sans",system-ui,sans-serif;color:#1f2933;line-height:1.7}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #d9e2ec;padding:4px 8px;text-align:left;vertical-align:top}.copied{white-space:pre-wrap}figure{margin:12px 0}figure svg{max-width:100%;height:auto;display:block}</style>',
    '</head>', '<body>', '<main>', ...body, '</main>', '</body>', '</html>',
  ].join('\n'));
}

// JSON を <script type="application/json"> に入れる。< > & と行区切りの文字を逃がし、</script> で頁が壊れないようにする。
const SCRIPT_UNSAFE = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, 'g');
const scriptJson = value => JSON.stringify(value).replace(SCRIPT_UNSAFE, character => `\\u${character.codePointAt(0).toString(16).padStart(4, '0')}`);

// ---- 正本の読み方の小道具 ----

const isUnconfirmed = definition => definition.status !== CONFIRMED && !CLOSED_ROW.test(definition.status ?? '');
const linkedIssueIds = (model, id) => {
  const ids = new Set();
  for (const reference of model.definitions[id]?.references ?? []) if (kindOf(reference.id) === 'ISS') ids.add(reference.id);
  for (const entry of model.incoming[id] ?? []) if (kindOf(entry.id) === 'ISS') ids.add(entry.id);
  const example = model.examples.find(row => row.id === id);
  if (example) for (const issueId of example.issues) ids.add(issueId);
  return [...ids].sort(compareIds);
};
const issueOf = (model, id) => model.issues.find(issue => issue.id === id) ?? null;
const openHeavyIssues = (model, id) => linkedIssueIds(model, id).map(issueId => issueOf(model, issueId)).filter(issue => issue && isOpenIssue(issue) && issueWeight(model, issue.id).heavy);

// 要求の文書（1 件 1 文書）の本文の全体を 1 行にした文。front matter・題（# 見出し）・注記（> の行）・表の区切りの行を除き、
// 残りの行を空白 1 つでつなぐ。回答用紙の要求の行に添え、伏せる時は本文ごと伏せる（伏せる単位は要求の文書 1 件）。
function requirementDocumentBody(text) {
  const lines = String(text).replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '').split('\n');
  return lines.map(line => line.trim()).filter(line => line && !/^# /.test(line) && !line.startsWith('>') && !/^\|[\s:|-]+\|$/.test(line)).join(' ');
}
// 要求の文書のパス（正本の組のフォルダーから）→ 本文の 1 行。
function requirementDocumentBodies(model, sources) {
  const paths = new Set(model.documents.filter(document => document.part === '要求').map(document => document.path));
  return new Map(sources.filter(source => paths.has(source.path)).map(source => [source.path, requirementDocumentBody(source.text)]));
}

// AI が足した、まだ人の印の無い行（要求・業務の決まり・非機能）。
// 道具が最初に展開した組では、担当の人の ○ がまだ要る重い観点の行（出どころが人の言葉と書いてある行）も入れる。
function aiRows(model, verified = []) {
  const unproven = new Set(unprovenHeavyRows(model, screenMarkState(model, { verified, accept: answer => insideVerified(answer, verified) })));
  return Object.values(model.definitions)
    .filter(definition => (['REQ', 'BR', 'NF'].includes(definition.kind) && isAiAdded(definition.source) && isUnconfirmed(definition)) || unproven.has(definition))
    .sort((a, b) => compareIds(a.id, b.id));
}

// 候補の付け直し: 問いの ID だけから決まる順列（おすすめと関係の無い順）に並べ替え、ア・イ・ウ… を付ける。
// 順列は、ID の FNV-1a を fmix32 で混ぜた値から、Lehmer の符号を 1 桁ずつ取って作る（候補の記号・文・おすすめは使わない）。
function hashOf(text) {
  let hash = 2166136261;
  for (const character of text) { hash ^= character.codePointAt(0); hash = Math.imul(hash, 16777619) >>> 0; }
  return hash;
}
function fmix32(value) {
  let hash = value >>> 0;
  hash ^= hash >>> 16; hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13; hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}
function permutationOf(id, count) {
  const seed = fmix32(hashOf(id));
  const pool = Array.from({ length: count }, (_, index) => index);
  const order = [];
  for (let step = 0; pool.length; step += 1) {
    const digit = fmix32((seed + Math.imul(step + 1, 0x9e3779b9)) >>> 0) % pool.length;
    order.push(pool.splice(digit, 1)[0]);
  }
  return order;
}
/**
 * 重い問いの候補を付け直す（純粋な関数）。並びは id と候補の数だけで決まる。
 * @param {string} id  問いの ID（ISS-NN・EX-NN）
 * @param {{ label: string, text: string }[]} choices  正本の候補
 * @returns {{ shown: { label: string, text: string, source: string }[], map: Record<string, string> }}  map は表示の記号 → 正本の記号
 */
export function relabelChoices(id, choices) {
  if (choices.length > KANA.length) throw new RangeError(`${id} の候補が ${choices.length} 個あり、付け直しの記号（${KANA.length} 個）より多いため、表示を作りません。`);
  const sorted = [...choices].sort((a, b) => compareCodePoints(a.label, b.label));
  const shown = permutationOf(id, sorted.length).map((position, index) => ({ label: KANA[index], text: sorted[position].text, source: sorted[position].label }));
  return { shown, map: Object.fromEntries(shown.map(choice => [choice.label, choice.source])) };
}

// 承認の列の言い方。
// 承認の列が読めない物（空・括弧の無い 止める・止めない（…） など）は「止めない」と書かず、読めないと書く。
const recommendationText = issue => { const text = textOf(issue.recommendation); return text !== null && !blank(text) && !/^おすすめは置かない/.test(text) ? text : null; };
const unreadableApprovalText = issue => `承認の列が読めません（${issue.approval.text === '' ? '空' : `「${issue.approval.text}」`}）。「止める（まとまり名）」「止める（全部）」「止めない」のどれかに直すまで、承認できません`;
function approvalText(issue) {
  if (approvalUnreadable(issue)) return unreadableApprovalText(issue);
  if (issue.approval.stops !== true) return '止めない（答えを待たずに作り始めます）';
  if (issue.approval.scope === 'all') return '答えるまで、どのまとまりも作り始めません';
  return `答えるまで、${issue.approval.units.join('・')}を作り始めません`;
}

// ---- 取り出し ----

/**
 * 変更の時に AI が読む範囲を出す。ids から関係（relations と incoming）を両向きに depth 段までたどる。
 * 未決・目標・問い・データはたどった先に入れるが、そこからは広げない。ids の属するまとまり（と共有の正本）の外のまとまりの定義は入れない。
 * rows は、たどった ID の定義の行と、共有の正本の ID の無い表の行のうち、たどった ID（未決・目標・問いを除く）を書いた行。
 * @param {import('./requirements-model.mjs').RequirementModel} model
 * @param {string[]} ids
 * @param {{ depth?: number }} [options]
 * @returns {{ ids: string[], units: string[], rows: { document: string, line: number, section: { h2: string|null, h3: string|null }, header: string[], cells: string[], id: string|null }[] }}
 */
export function extractRequirementScope(model, ids, { depth = SCOPE_DEPTH } = {}) {
  if (!model || !model.definitions) throw new TypeError('extractRequirementScope には parseRequirementSet のモデルを渡します。');
  if (!Number.isInteger(depth) || depth < 0) throw new RangeError(`たどる深さは 0 以上の整数（受け取った値: ${String(depth)}）。`);
  const starts = [...new Set(ids)].filter(id => Object.hasOwn(model.definitions, id));
  const allowedUnits = new Set(starts.map(id => model.definitions[id].unit).filter(Boolean));
  const allowed = id => { const definition = model.definitions[id]; return Boolean(definition) && (definition.unit === null || allowedUnits.has(definition.unit)); };
  const found = new Set(starts);
  let frontier = starts.filter(id => !SCOPE_LEAF_KINDS.includes(kindOf(id)));
  for (let step = 0; step < depth && frontier.length; step += 1) {
    const next = [];
    for (const id of frontier) {
      const neighbours = [
        ...model.relations.filter(relation => relation.from === id).map(relation => relation.to),
        ...(model.incoming[id] ?? []).map(entry => entry.id),
      ];
      for (const neighbour of neighbours) {
        if (found.has(neighbour) || !allowed(neighbour)) continue;
        found.add(neighbour);
        if (!SCOPE_LEAF_KINDS.includes(kindOf(neighbour))) next.push(neighbour);
      }
    }
    frontier = next;
  }
  const sorted = [...found].sort(compareIds);
  const mentionable = new Set(sorted.filter(id => !['ISS', 'G', 'Q'].includes(kindOf(id))));
  const rows = [];
  for (const table of model.tables) {
    const idIndex = table.header.findIndex(name => name === 'ID' || name.endsWith('ID'));
    for (const row of table.rows) {
      const id = idIndex >= 0 && /^[A-Z]+-\d+$/.test(row.cells[idIndex]) ? row.cells[idIndex] : null;
      const include = id !== null
        ? found.has(id) && model.definitions[id]?.document === table.document && model.definitions[id]?.line === row.line
        : row.cells.some(value => parseRelationCell(value).some(reference => mentionable.has(reference.id)));
      if (include) rows.push({ document: table.document, line: row.line, section: table.section, header: table.header, cells: row.cells, id });
    }
  }
  rows.sort((a, b) => compareCodePoints(a.document, b.document) || a.line - b.line);
  return { ids: sorted, units: [...allowedUnits].sort(compareCodePoints), rows };
}

// ---- 回答用紙 ----

// 1 往復目に先頭へ置く「人しか知らないこと（目的など）」の問いの数の上限（目標 G に結ぶ未決）。
const GOAL_QUESTIONS = 2;
// 未決が目標（G）に結ぶか（未決の行が G を指すか、G の行が未決を指す）。
const linksGoal = (model, issueId) => (model.definitions[issueId]?.references ?? []).some(reference => kindOf(reference.id) === 'G')
  || (model.incoming[issueId] ?? []).some(entry => kindOf(entry.id) === 'G');

// 答える人の問い。now は今聞く物（askedNow。決める時が作る前の物〔空・— も作る前と見る〕と、道具が依頼から立てた問いを AI が後ろへ動かしただけの物）。
// 並び: 目標に結ぶ今聞く未決（GOAL_QUESTIONS 件まで）→ 止める（全部）→ 止める → 重い → ID の順。
// 例は、人の答えの無い物と、人の答えはあるが照合の通った画面の取り込みにその答える人の決まった答えが無い重い例（会話・依頼から
// 書いた答え。承認の止め approvalBlockers の unmarkedHeavy と同じ判定）を問いにする（会話で聞いた答えも、画面で本人に確かめる）。
// 会話の答えは問いに出さない（重い問いに既定の答えを置かない。confirm: true の印だけを付ける）。
function questionUnits(model, answerer, verified = []) {
  const items = [], deferrals = screenDeferrals(model, verified);
  for (const issue of model.issues) {
    if (!isOpenIssue(issue) || issue.answerer.name !== answerer.name) continue;
    const stops = issue.approval.stops === true, now = askedNow(issue, deferrals);
    items.push({ kind: 'ISS', id: issue.id, issue, heavy: issueWeight(model, issue.id).heavy, stops, stopsAll: stops && issue.approval.scope === 'all', when: decidedBeforeBuild(issue) || !now ? issue.when : '作る前', now, goal: linksGoal(model, issue.id) });
  }
  const answeredOnScreen = screenAnswerLookup(model, verified);
  for (const example of model.examples) {
    if (example.answerer.name !== answerer.name) continue;
    const heavy = rowWeight(model, example.id).heavy;
    // 人の答えのある例: 重い例で、画面の答えが無い物だけを確かめの問いに戻す。
    const confirm = example.answer.answered && heavy && !answeredOnScreen(example.id, example.answerer.name);
    if (example.answer.answered && !confirm) continue;
    const linked = example.issues.map(id => issueOf(model, id)).filter(issue => issue && isOpenIssue(issue));
    // 重い例は、画面の答えが来るまで承認を止める（approvalBlockers の unmarkedHeavy。結ぶ未決の決める時を見ない）ので、
    // 結ぶ未決が後で決める物だけでも今回の問いにする（承認を止める物は必ず問いにする）。
    const now = heavy || !linked.length || linked.some(decidedBeforeBuild);
    const when = now ? '作る前' : linked[0].when;
    const stopping = linked.filter(issue => issue.approval.stops === true);
    // stops は結ぶ未決の承認の列だけから決める（並びと nextStopping）。重い例も承認を止めるが、並びと知らせに数えるのは見出しの直しとあわせて後で扱う。
    items.push({ kind: 'EX', id: example.id, example, heavy, stops: stopping.length > 0, stopsAll: stopping.some(issue => issue.approval.scope === 'all'), when, now, goal: false, confirm });
  }
  items.sort((a, b) => Number(b.stopsAll) - Number(a.stopsAll) || Number(b.stops) - Number(a.stops) || Number(b.heavy) - Number(a.heavy) || compareIds(a.id, b.id));
  const goals = items.filter(item => item.now && item.goal).slice(0, GOAL_QUESTIONS);
  return [...goals, ...items.filter(item => !goals.includes(item))];
}

const glossaryRows = model => model.tables
  .filter(table => table.header[0] === '用語' && table.header.includes('意味'))
  .flatMap(table => table.rows.map(row => ({ term: textOf(row.cells[0]), meaning: textOf(row.cells[table.header.indexOf('意味')]), cells: row.cells, document: table.document, line: row.line })))
  .filter(row => row.term !== null);

// 回答の画面の止めの理由（点検の code → 人が読む名前）。
const HOLD_REASON_LABELS = Object.freeze({
  'template-row-left': '雛形の「未確定」の行・節', 'non-functional-aspect-uncovered': '覆っていない非機能の観点',
  'heavy-aspect-provisional': '仮の答えを置いた重い非機能の観点', 'unknown-answerer': '答える人が決まっていない未決',
});
const holdReasonText = counts => Object.entries(counts).map(([code, count]) => `${HOLD_REASON_LABELS[code] ?? code} ${count} 件`).join('・');
const NO_HOLDS = Object.freeze({ total: 0, counts: {}, units: [], held: new Set(), all: false });
// まとまりの一覧（行・問い・絵が及ぶまとまり）が、回答の画面の止め（answerScreenHolds）で止まるか。止まったまとまりに及ぶ物だけを止める。
// まとまりを持たない物（空の一覧）は、全部のまとまりが止まる時（共有の文書に AI が埋める物が残る時を含む）だけ止める。
const heldBy = (holds, units) => holds.all || units.some(unit => holds.held.has(unit));

// 全部の問いが止まった答える人の、準備中の回答用紙（問い・書き出し・取り込みの口を出さない）。
function preparingSheet(answerer, holds, heldItems) {
  const reasons = holds.units.length ? holds.units : [];
  const lines = [`# 回答用紙 — ${answerer.name}（準備中）`, ''];
  const head = [
    `読む人: ${answerer.name}（${answerer.who ?? '—'}）`,
    `この回答の画面は準備中です。AI が埋める物が ${holds.total} 件残っているため（${holdReasonText(holds.counts) || '—'}）、問い ${heldItems.length} 件を出していません。`,
    `AI に「${PREPARING_REQUEST}」と伝えてください。`,
  ];
  lines.push(...head.map(item => `- ${item}`), '');
  const text = finish(lines.join('\n'));
  const held = { questions: heldItems.length, ids: heldItems.map(item => item.id), preparing: true, total: holds.total, reasons: { ...holds.counts }, units: reasons.map(entry => entry.unit) };
  return { text, chars: characters(text), minutes: 0, asked: [], deferred: [], data: { qs: [], ai: [], notes: [], gloss: [] }, head, nextText: '', figures: [], references: [], held, preparing: true };
}

function buildAnswerSheet(model, answerer, figures, state, verified = [], bodies = new Map(), holds = NO_HOLDS, redraw = null, fallbackIds = new Set()) {
  // 回答の画面の止め: AI が埋める物が残るまとまりの問い・行・絵は出さない（雛形を埋めてから回答の画面を渡す）。
  const itemUnits = item => (item.kind === 'ISS' ? issueUnits(model, item.id) : unitsOf(model, item.id));
  const everyItem = questionUnits(model, answerer, verified);
  const heldItems = everyItem.filter(item => heldBy(holds, itemUnits(item)));
  const mine = everyItem.filter(item => !heldItems.includes(item));
  if (holds.all || (heldItems.length && !mine.length)) {
    state.relabels = {};
    state.hidden = [];
    state.nextStopping = [];
    state.hiddenTexts = [];
    return preparingSheet(answerer, holds, heldItems);
  }
  const heldUnitNames = [...new Set(heldItems.flatMap(item => itemUnits(item).filter(unit => holds.held.has(unit))))]
    .sort((a, b) => model.units.findIndex(unit => unit.name === a) - model.units.findIndex(unit => unit.name === b));
  const heldInfo = heldItems.length ? {
    questions: heldItems.length, ids: heldItems.map(item => item.id), preparing: false, total: holds.units.filter(entry => heldUnitNames.includes(entry.unit)).reduce((sum, entry) => sum + entry.total, 0),
    reasons: holds.units.filter(entry => heldUnitNames.includes(entry.unit)).reduce((all, entry) => { for (const [code, count] of Object.entries(entry.counts)) all[code] = (all[code] ?? 0) + count; return all; }, {}),
    units: heldUnitNames,
  } : null;
  const now = mine.filter(item => item.now);
  const later = mine.filter(item => !item.now);
  const unitSet = new Set(answerer.units);
  const myFigures = figures.filter(figure => figure.units.some(unit => unitSet.has(unit)) && !heldBy(holds, figure.units));
  const heavyMine = new Set(model.issues.filter(issue => isOpenIssue(issue) && issue.answerer.name === answerer.name && issueWeight(model, issue.id).heavy).map(issue => issue.id));
  // 伏せるのは、本人が答える重い問いで中身が決まる行のうち、その問いを今回聞く物（未決の問いそのものと、例の問いに
  // 「あわせて答えてください」で入れた未決）と、作る前に決めるので次の回に必ず聞く物（10 問・30 分の上限で回った物）に結ぶ行
  // （要件 3 節: 同じ回答用紙の中で伏せ、AI のおすすめを先に見せない）。決める時が後（試作を見て・使い始める前）の重い問いに
  // 結ぶ行は伏せない。伏せると、その行に印を付けられる回が作る前に来ず、承認の止め（印の無い重い前提）が消えない。
  const deferrals = screenDeferrals(model, verified);
  const heavyBeforeBuild = new Set(model.issues.filter(issue => heavyMine.has(issue.id) && askedNow(issue, deferrals)).map(issue => issue.id));
  const askedHeavyOf = asked => new Set([...heavyBeforeBuild, ...asked.flatMap(item => item.kind === 'ISS' ? [item.id] : item.example.issues)
    .filter(issueId => heavyMine.has(issueId))]);
  // 画面の答えから書いた行（出どころに「画面の答え <印> <問いの ID>」）で、この人の答えから書いたのに、○ と数えない物
  // （文が答えと一致しない・答える人でない。答えから書いた行を伏せない）。この人の画面の「AI が足したこと」の先頭に、伏せずに出す。
  const ownRow = definition => screenAnswerRows(model, definition, verified).some(row => row.person === answerer.name && !row.counts);
  // 印 × ？ を受けて立てた未決（その行への書き出しの印を持つ未決）で、この人が答える物に結ぶ行（× ？ を受けた未決に結ぶ行を伏せない）。
  // この人の画面に必ず出し、伏せない（文はすでに画面で見せている）。
  const markedForMe = id => markedIssuesOf(model, id).some(issue => issue.answerer.name === answerer.name);
  const markState = screenMarkState(model, { verified, accept: answer => insideVerified(answer, verified) });
  // ？ の名指し: 今の文に ？ を付けて、ほかの答える人を 1 人だけ名指しした行は、名指しされた人が今の文に印を付けるまで、名指しした本人の画面に出さず、
  // 名指しされた人の画面に出す。2 人が互いに名指しした行は、依頼した人の画面に出す（誰の画面にも出ない行を作らない）。
  const marksOf = id => markState.get(id)?.people ?? [];
  const markedNow = (id, person) => marksOf(id).some(entry => entry.person === person && entry.current);
  const requesterName = requesterOf(model)?.name ?? null;
  const passedAway = id => { const passes = markPasses(marksOf(id)); return passes.mutual ? passes.to(answerer.name) !== null && answerer.name !== requesterName : passes.waiting(answerer.name); };
  // ？ で 1 人だけに回し、その人の答えで解けた行（まだ ○ は要る）は、回した本人にはもう聞かない。○ は、回された人の画面（markedForMe）で付ける。
  const settledByOther = id => { const own = marksOf(id).find(entry => entry.person === answerer.name && entry.via === 'mark' && entry.mark === '？' && entry.current && entry.resolved);
    return Boolean(own) && (own.named ?? []).length === 1 && markedIssuesOf(model, id).some(issue => issue.answerer.name === own.named[0]) && !marksOf(id).some(entry => entry.person === own.named[0] && entry.current); };
  const passedToMe = id => { const passes = markPasses(marksOf(id)); return passes.mutual ? answerer.name === requesterName : !markedNow(id, answerer.name) && marksOf(id).some(entry => passes.to(entry.person) === answerer.name); };
  // AI が足したこと: このまとまりの行と、答える人がこの人の非機能（と上の 2 つ）。
  const allRows = aiRows(model, verified).filter(definition => {
    // 止まったまとまりの行は印も聞かない（雛形を埋めた後の文で聞く）。
    if (heldBy(holds, unitsOf(model, definition.id))) return false;
    if (ownRow(definition) || markedForMe(definition.id) || passedToMe(definition.id)) return true;
    // 割り当ての無い、承認を止める行（答える人の列が空の非機能・読む人のいないまとまりの行）は、依頼した人の画面に出す。
    return rowAssignees(model, definition).includes(answerer.name) || fallbackIds.has(definition.id);
  });
  // この人の答えの文がそのまま入っていて、この人の ○ と数えた行は、もう一度の印を聞かない。
  const countedForMe = id => (markState.get(id)?.people ?? []).some(entry => entry.via === 'answer' && entry.person === answerer.name && entry.mark === '○' && entry.current && !entry.against);
  // 中身の無い重い行（値が空で、開いた未決に結ぶ重い観点の行）は、印の行として出さない（中身は問いの答えで決まる）。
  // この人が答える重い問いに結ぶ物は、伏せた行の一覧（承認の 1 枚と図の伏せ）には今までどおり入れる。
  const hollowRows = allRows.filter(definition => isHollowHeavyRow(model, definition));
  const rows = allRows.filter(definition => !hollowRows.includes(definition) && !countedForMe(definition.id) && !passedAway(definition.id) && !settledByOther(definition.id));
  const ownIds = new Set(rows.filter(ownRow).map(definition => definition.id));
  // 後で決める重い問い: この人が答える物で、照合の通った画面の「決めてよい」の ○ がまだ無い物を、印の行として出す（問いそのものを聞く物は除く）。
  const deferredIssues = model.issues.filter(issue => issue.answerer.name === answerer.name && isDeferredHeavyIssue(model, issue) && !askedNow(issue, deferrals) && !deferralConfirmed(markState, issue, deferrals)
    && !heldBy(holds, issueUnits(model, issue.id)));
  const relabels = {}, hidden = [], hiddenWords = [];
  const render = count => {
    const asked = now.slice(0, count);
    const pending = [...now.slice(count), ...later];
    const heavyAsked = askedHeavyOf(asked);
    const askedIssueIds = new Set(asked.filter(item => item.kind === 'ISS').map(item => item.id));
    // 伏せない行: この人の答えから書いた行と、この人が答える、印 × ？ を受けて立てた未決に結ぶ行。
    const waitsHeavy = id => !ownIds.has(id) && !markedForMe(id) && linkedIssueIds(model, id).some(issueId => heavyAsked.has(issueId));
    // 伏せた行を出す問い: 伏せる理由の重い未決ごとに、それを聞くこの用紙の重い問い（未決の問いそのもの、
    // 無ければその未決を結ぶ例の問い）。どれかの未決をこの用紙の重い問いで聞かなければ null（この回は文を出さない）。
    const openAfter = id => {
      const ids = new Set();
      for (const issueId of linkedIssueIds(model, id).filter(issueId => heavyAsked.has(issueId))) {
        const own = asked.filter(item => item.heavy && item.kind === 'ISS' && item.id === issueId);
        const found = own.length ? own : asked.filter(item => item.heavy && item.kind === 'EX' && item.example.issues.includes(issueId));
        if (!found.length) return null;
        for (const item of found) ids.add(item.id);
      }
      return ids.size ? asked.filter(item => ids.has(item.id)).map(item => item.id) : null;
    };
    for (const definition of hollowRows) if (waitsHeavy(definition.id) && !hidden.includes(definition.id)) hidden.push(definition.id);
    const lines = [];
    const data = { qs: [], ai: [], notes: [], gloss: [] };
    lines.push(`# 回答用紙 — ${answerer.name}`, '');
    const head = [
      `読む人: ${answerer.name}（${answerer.who ?? '—'}）`,
      // まとまりの割り当ても注記も無い人（データの中身だけを答える人など）には、この行を出さない。
      ...(answerer.units.length || answerer.note ? [`主に読むまとまり: ${answerer.units.length ? answerer.units.join('、') : `—（${answerer.note}）`}`] : []),
      '答え方: 候補から選ぶ、直して書く、違う所を番号で指す、のどれでも構いません。「分からない」「ほかの人に聞く（誰に）」も答えです。',
      '何も書かない所は「確かめていない」と数えます。「そのとおり」とは扱いません。',
      // 一部のまとまりだけが止まる時の案内（止まったまとまりの問いはこの画面に出さない）。
      ...(heldInfo ? [`準備中のまとまり: ${heldInfo.units.join('、')}（AI が埋める物 ${heldInfo.total} 件が残るため（${holdReasonText(heldInfo.reasons)}）、このまとまりの問い ${heldInfo.questions} 件をまだ出していません。AI に「${PREPARING_REQUEST}」と伝えてください）`] : []),
    ];
    lines.push(...head.map(item => `- ${item}`), '');
    // 絵
    const figureQuestions = myFigures.length ? 1 : 0;
    if (myFigures.length) {
      lines.push(`## 絵で確かめること（絵 ${myFigures.length} 枚）`, '', '正本から道具が描いた絵です。画面は低い精度の見本で、表の行は架空の例です。', '',
        '**絵の問.** 絵のとおりに仕事が進みますか。違う所、足りない画面・状態・操作、例の数字のおかしな所があれば、絵の番号と一緒に書いてください。何も書かないと「確かめていない」と数えます。', '', '- 答え:', '');
      const marks = new Map();
      myFigures.forEach((figure, index) => {
        lines.push(`### 絵 ${index + 1}. ${figure.title}`, '', `![絵 ${index + 1}. ${figure.title}](図/${figure.name})`, '');
        figure.issues.forEach((issueId, position) => { const key = `絵 ${index + 1} の ？${position + 1}`; marks.set(key, issueId); });
      });
      if (marks.size) {
        lines.push('### 絵の中の ？ の意味（まだ決まっていない所）', '');
        for (const [key, issueId] of marks) {
          const text = shownQuestionTitle(issueOf(model, issueId)?.title ?? issueId);
          lines.push(`- ${key}: ${text}〔${issueId}〕`);
          data.notes.push({ mark: key, text, id: issueId });
        }
        lines.push('');
      }
    }
    // 問い
    lines.push(`## 答えてほしいこと（${asked.length} 件。答えるまで作り始めない物から順に）`, '',
      '◆ の問いは重い問い（戻せない・影響が広い・業務の決まり・権限と個人情報・範囲・作り始めるのを止める）なので、おすすめを置いていません。候補から選ぶか、書いて答えてください。AI の見立ては、答えた後に開けます。', '');
    asked.forEach((item, index) => {
      const n = index + 1;
      // alsoIds: 例の問いに「あわせて答えてください」で入れた未決（この人が答える開いた未決）の ID。取り込みが回答の記録の行の未決の列に書く。
      const question = { n, id: item.id, kind: item.kind, heavy: item.heavy, text: '', cands: [], rec: null, ai: null, also: '', alsoIds: [], trouble: '', approval: '' };
      if (item.kind === 'ISS') {
        const issue = item.issue;
        question.text = shownQuestionTitle(issue.title);
        question.trouble = issue.trouble ?? '';
        // 困ることに【名前】値の並びがある問い: 前置きと、名前と値の並びに分けて見せる（題の印には頼らない）。
        const split = markedParts(question.trouble);
        if (split.parts.length > 0) { question.troubleLead = split.lead; question.troubleParts = split.parts; }
        // 骨子の直しの問いだけ: 問いごとの指紋にも、困ることの文を入れる（下の prints）。
        if (isBriefAmendTitle(issue.title)) question.amend = true;
        // 前に回した人へ戻ってきた問い（決められる人がいない問い）: 誰に聞くと答えたかを見せ、「ほかの人に聞く」を出さない（決めるか、「分からない」から後で決めるに進む）。
        const passed = passedBefore(model, verified, issue.id, answerer.name);
        if (passed) { question.noAsk = true; question.returned = passed; question.returnedText = `前に「${passed.to}」に聞くと答えた問いです。${passed.from ? `${passed.from}は、あなたに聞いてほしいと答えました。` : 'あなたに戻ってきました。'}もう一度ほかの人には回せません。決めるか、「分からない」を選んで後で決めるに進んでください。`; }
        // これまでの答え（ほかの人の「分からない」・「ほかの人に聞く」）と、決める人への出口の文。頁のデータにだけ置く（用紙の文・版・指紋には入れない。
        // ほかの人の取り込みで、答えている途中の人の版が変わって断られないように）。
        const before = unknownBefore(model, verified, issue, answerer.name);
        if (before.length) {
          question.before = before;
          const decider = String(issue.decider ?? '').trim();
          if ((EMPTY.test(decider) ? requesterOf(model)?.name ?? null : decider) === answerer.name) question.exit = /^戻せない/.test(String(issue.reversible ?? '')) ? UNKNOWN_EXIT_LATER : `${UNKNOWN_EXIT_DECIDE}${UNKNOWN_EXIT_LATER}`;
        }
        // 道具が依頼から立てた問いは、行の列が「止めない」でも（軽い問い・AI が後ろへ動かした重い問い）、答えるまで依頼を承認できない。
        // 軽い問いには needed を置く（頁が、答えなくても進めると言わない）。
        const needed = isRequestRaisedIssue(issue) && issue.approval.stops !== true;
        if (needed && !item.heavy) question.needed = true;
        question.approval = needed ? '答えるまで、承認できません' : approvalText(issue);
        lines.push(`**問 ${n}.** ${item.heavy ? '◆ ' : ''}${shownQuestionTitle(issue.title)}〔${issue.id}〕`, '');
        if (item.heavy) {
          if (issue.candidates.kind === 'choices') {
            const { shown, map } = relabelChoices(issue.id, issue.candidates.choices);
            relabels[issue.id] = map;
            question.cands = shown.map(choice => ({ label: choice.label, text: choice.text }));
            lines.push(`- 候補: ${shown.map(choice => `${choice.label}: ${choice.text}`).join(' ')}（どれでもない時は書いてください）`);
          } else {
            lines.push(`- 候補: 書いて答えてください${issue.candidates.example ? `（例: ${issue.candidates.example}）` : ''}`);
          }
          const recommendation = recommendationText(issue);
          // 見立ての記号は表示の記号（付け直した後の記号）にする。画面が「最初の答えと同じか違うか」を出すため。
          const label = issue.recommendationLabel && relabels[issue.id]
            ? Object.keys(relabels[issue.id]).find(shown => relabels[issue.id][shown] === issue.recommendationLabel) ?? null
            : null;
          question.ai = recommendation !== null || label !== null ? { label, text: recommendation ?? '' } : null;
        } else {
          if (issue.candidates.kind === 'choices') {
            question.cands = issue.candidates.choices.map(choice => ({ label: choice.label, text: choice.text }));
            lines.push(`- 候補: ${issue.candidates.choices.map(choice => `${choice.label}: ${choice.text}`).join(' ')}`);
          }
          const recommendation = recommendationText(issue);
          question.rec = issue.recommendationLabel ? `${issue.recommendationLabel}${recommendation !== null ? `。${recommendation}` : ''}` : recommendation;
          lines.push(`- おすすめ: ${question.rec ?? '無し。答えを書いてください'}`);
        }
        if (question.troubleParts) lines.push(`- 決めないと困ること: ${question.troubleLead || '—'}`, ...question.troubleParts.map(part => `  - ${part.name}: ${part.value}`), `- 承認: ${question.approval}`, '- 答え:', '');
        else lines.push(`- 決めないと困ること: ${issue.trouble ?? '—'}`, `- 承認: ${question.approval}`, '- 答え:', '');
      } else {
        const example = item.example;
        const linked = example.issues.map(id => issueOf(model, id)).filter(issue => issue && isOpenIssue(issue));
        question.text = example.scene;
        question.trouble = linked.map(issue => issue.trouble).find(text => !blank(text)) ?? '';
        // 重い例は、答える人の画面の決まった答えが来るまで、例が及ぶまとまりの承認を止める（承認の止めの approvalBlockers の
        // 印の無い重い前提と同じ。結ぶ未決が止めない物でも「止めない」と出さない）。
        // 止めるまとまりは、例が及ぶまとまりと、結ぶ未決が止めるまとまりの和を 1 文にする（どれかが全部なら全部）。
        if (item.heavy) {
          const own = unitsOf(model, example.id);
          const stopping = linked.filter(issue => issue.approval.stops === true && !approvalUnreadable(issue));
          const all = !own.length || stopping.some(issue => issue.approval.scope === 'all');
          const order = name => { const index = model.units.findIndex(unit => unit.name === name); return index < 0 ? model.units.length : index; };
          const units = [...new Set([...own, ...stopping.flatMap(issue => issue.approval.units ?? [])])].sort((a, b) => order(a) - order(b));
          question.approval = [all ? '答えるまで、どのまとまりも作り始めません' : `答えるまで、${units.join('・')}を作り始めません`,
            ...new Set(linked.filter(approvalUnreadable).map(approvalText))].join('。');
        } else {
          question.approval = linked.length ? [...new Set(linked.map(approvalText))].join('。') : '止めない（答えを待たずに作り始めます）';
        }
        // 同じ用紙で未決そのものを問いにしている物は、あわせない（1 つの未決を問い 1 つで聞く。重ねると記号の違う問いで何度も聞く）。
        const alsoIssues = linked.filter(issue => issue.answerer.name === answerer.name && !askedIssueIds.has(issue.id));
        question.also = alsoIssues.map(issue => `${shownQuestionTitle(issue.title)}〔${issue.id}〕`).join('。');
        question.alsoIds = alsoIssues.map(issue => issue.id);
        lines.push(`**問 ${n}.** ${item.heavy ? '◆ ' : ''}${example.scene}〔${example.id}〕`, '');
        if (example.candidates.kind === 'choices') {
          if (item.heavy) {
            const { shown, map } = relabelChoices(example.id, example.candidates.choices);
            relabels[example.id] = map;
            question.cands = shown.map(choice => ({ label: choice.label, text: choice.text }));
            lines.push(`- 候補: ${shown.map(choice => `${choice.label}: ${choice.text}`).join(' ')}（どれでもない時は書いてください）`);
            if (example.recommendation) {
              const label = shown.find(choice => choice.source === example.recommendation.label)?.label ?? null;
              question.ai = { label, text: example.recommendation.note ?? linked.map(issue => issue.recommendation).find(text => !blank(text)) ?? '' };
            }
          } else {
            question.cands = example.candidates.choices.map(choice => ({ label: choice.label, text: choice.text }));
            lines.push(`- 候補: ${example.candidates.choices.map(choice => `${choice.label}: ${choice.text}`).join(' ')}`);
            if (example.recommendation) {
              question.rec = `${example.recommendation.label}${example.recommendation.note ? `。${example.recommendation.note}` : ''}`;
              lines.push(`- おすすめ: ${question.rec}`);
            }
          }
        } else {
          lines.push(`- 候補: ${example.candidates.text || '書いて答えてください'}`);
        }
        // 会話で聞いた答えのある重い例: 答えは出さず（既定の答えを置かない）、画面で選び直してもらう。
        if (item.confirm) lines.push('- 会話で答えをもらった例です。画面で、もう一度選ぶか書いて確かめてください（会話の答えはここに出しません）。');
        if (question.also) lines.push(`- あわせて答えてください: ${question.also}`);
        lines.push(`- 決めないと困ること: ${question.trouble || '—'}`, `- 承認: ${question.approval}`, '- 答え:', '');
      }
      data.qs.push(question);
    });
    if (!asked.length) lines.push('- 無し', '');
    // 次に聞くこと: 今回の例の問いに「あわせて」で入れた未決は、同じ用紙の次に聞くことに並べない（今回の問いで答える）。
    const alsoAsked = new Set(data.qs.flatMap(question => question.alsoIds));
    const deferred = pending.filter(item => !alsoAsked.has(item.id));
    // AI が足したこと
    lines.push('## AI が足したこと（1 行ずつ印を付けてください）', '',
      '答えた人の言葉に無く、AI が足したことです。○ そのとおり / × 違う / ？ 分からない を［ ］に書いてください。', '',
      '- ◆ の行は重い前提です。印が付くまで、その行に関わるまとまりを作り始めません。',
      '- ◆ の無い行は、印が無ければ「確かめていない」と数えます。',
      `- 「${HIDDEN_TEXT}」の行は、この人が答える ◆ の問いの答えで中身が決まる行です。AI の案を先に見せないように、答えが出てから中身を書きます。`, '');
    // 先頭は、この人の答えから書いた行（答えから書いた行を伏せない）。次に種類ごと。
    // 人の出どころの重い行（道具が最初に展開した組で、担当の人の ○ がまだ要る行）は、種類の見出しでなく、確かめが要る決まりの見出しで出す。
    const ownerIds = new Set(rows.filter(definition => !isAiAdded(definition.source) && !ownIds.has(definition.id)).map(definition => definition.id));
    const groups = [[null, OWN_ROWS_LABEL], ['OWNER', OWNER_CHECK_GROUP], ['REQ', '要求'], ['BR', '業務の決まり'], ['NF', '使い方・速さ・守りなど（非機能）']];
    let anyAi = false;
    for (const [kind, label] of groups) {
      const list = rows.filter(definition => (kind === null ? ownIds.has(definition.id) : kind === 'OWNER' ? ownerIds.has(definition.id)
        : definition.kind === kind && !ownIds.has(definition.id) && !ownerIds.has(definition.id)));
      if (!list.length) continue;
      anyAi = true;
      lines.push(`**${label}**`, '');
      for (const definition of list) {
        const heavy = rowWeight(model, definition.id).heavy;
        // 印の行の文は markRowText（取り込みの指紋と、画面の答えとの一致を見るのと同じ文）に出どころを添えた物。
        // 要求の文書から読んだ要求は、文書の本文の全体を添える（伏せる時は本文ごと伏せ、答えの後に出す文 rowText に入れる）。
        const body = definition.kind === 'REQ' ? bodies.get(definition.document) : undefined;
        // ほかの答える人が画面に書いた 1 文をそのまま使った行は、英数字の印でなく、誰が書いた文かを出す（知らない事なら、書いた人に任せられる）。
        const said = screenSentenceRows(model, definition, verified).find(row => row.saidByOther && row.person !== answerer.name);
        const origin = said ? `${said.person}が画面に書いた文（${said.place}）` : shownSource(definition.source);
        const text = `${markRowText(definition)} — 出どころ: ${origin}${body ? ` — 本文: ${body}` : ''}`;
        if (waitsHeavy(definition.id)) {
          if (!hidden.includes(definition.id)) hidden.push(definition.id);
          // 回答用紙の md には文を出さない（答える前の人も読む）。回答の画面のデータには、答えの後に出す文（rowText）と、
          // どの問いの答えの後に出すか（after: この用紙の重い問いの ID）を持たせる。画面は after の問いの
          // すべてに答えが入るまで文を描かない。伏せる理由の重い未決のどれかをこの用紙で聞かない（次の回に回った）時は持たせない。
          const after = openAfter(definition.id);
          lines.push(`- ${heavy ? '◆' : ''}（${HIDDEN_TEXT}）${label} 1 件〔${definition.id}〕`);
          data.ai.push({ group: label, id: definition.id, markable: false, heavy, hidden: true, text: `${label} 1 件（${HIDDEN_TEXT}）`, ...(after ? { after, rowText: text, ...(said?.handsBack ? { saidBy: said.person } : {}) } : {}) });
          continue;
        }
        lines.push(`- ［ ］${heavy ? '◆ ' : ''}${text}〔${definition.id}〕`);
        data.ai.push({ group: label, id: definition.id, markable: true, heavy, hidden: false, text, ...(kind === null ? { own: true } : {}), ...(said?.handsBack ? { saidBy: said.person } : {}) });
      }
      lines.push('');
    }
    // 後で決める重い問い: 「〈ID〉は〈決める時〉に決めてよい」に印を付けてもらう（× ？ なら AI が決める時を作る前に直す）。
    // 今回の問い（未決そのものか、例の問いに「あわせて」入れた物）で聞く未決は出さない（答えで決まるので、後で決めてよいかを重ねて聞かない）。
    const askedNowIds = new Set(asked.flatMap(item => (item.kind === 'ISS' ? [item.id] : item.example.issues)));
    const deferredRows = deferredIssues.filter(issue => !askedNowIds.has(issue.id));
    if (deferredRows.length) {
      anyAi = true;
      lines.push(`**${DEFERRAL_GROUP}**`, '');
      for (const issue of deferredRows) {
        const text = deferralRowText(issue);
        lines.push(`- ［ ］◆ ${text}〔${issue.id}〕`);
        data.ai.push({ group: DEFERRAL_GROUP, id: issue.id, markable: true, heavy: true, hidden: false, text });
      }
      lines.push('');
    }
    if (!anyAi) lines.push('- 無し', '');
    // 次に聞くこと（ここから後ろは今回は読まなくてよいので、字数と目安の時間に数えない）
    const askedChars = characters(lines.join('\n'));
    lines.push(`## 次に聞くこと（${deferred.length} 件。今は答えなくてよい）`, '');
    const nextLines = deferred.map(item => `- ${item.heavy ? '◆ ' : ''}${item.kind === 'ISS' ? shownQuestionTitle(item.issue.title) : item.example.scene}（決める時: ${item.when ?? '—'}）〔${item.id}〕`);
    lines.push(...(nextLines.length ? nextLines : ['- 無し']), '');
    // 言葉
    const bodyText = lines.join('\n');
    const words = glossaryRows(model).filter(row => bodyText.includes(row.term));
    lines.push('## 言葉', '');
    for (const word of words) {
      const issues = word.cells.flatMap(value => parseRelationCell(value, ['ISS']).map(reference => reference.id));
      const hide = issues.some(issueId => heavyAsked.has(issueId));
      const meaning = hide ? `（${HIDDEN_TEXT}）` : word.meaning ?? '—';
      if (hide && word.meaning) hiddenWords.push(word.meaning);
      lines.push(`- ${word.term}: ${meaning}`);
      data.gloss.push({ term: word.term, text: meaning });
    }
    if (!words.length) lines.push('- 無し');
    const text = finish(lines.join('\n'));
    const chars = askedChars;
    const minutes = chars / ANSWER_SHEET_LIMITS.charsPerMinute + (asked.length + figureQuestions) * ANSWER_SHEET_LIMITS.minutesPerQuestion + myFigures.length * ANSWER_SHEET_LIMITS.minutesPerFigure;
    return { text, chars, minutes, asked, deferred, data, head, nextText: nextLines.join('\n') };
  };
  // 重い問いは 10 件まで（軽い問いと軽い行の印は数えない。入りきらない重い問いは次の回に回し、承認は止めたまま）。
  // 目安が 30 分を超える間は、後ろの問いを次の回へ回す（1 件は残す）。
  let count = 0;
  for (let heavy = 0; count < now.length; count += 1) {
    if (!now[count].heavy) continue;
    if (heavy === ANSWER_SHEET_LIMITS.questions) break;
    heavy += 1;
  }
  let sheet;
  for (;;) {
    for (const key of Object.keys(relabels)) delete relabels[key];
    hidden.length = 0;
    hiddenWords.length = 0;
    sheet = render(count);
    if (sheet.minutes <= ANSWER_SHEET_LIMITS.minutes || count <= 1) break;
    count -= 1;
  }
  state.relabels = { ...relabels };
  state.hidden = [...hidden].sort(compareIds);
  // その人にまだ伏せている文（伏せた行の名前・非機能の値と、伏せた言葉の意味）。参考の図のセルがこの文に当たれば、そのセルの文だけを替える。
  state.hiddenTexts = [...hiddenRowTexts(model, state.hidden), ...hiddenWords];
  const visibleNames = visibleNamesOf(model, state.hidden);
  // 今聞く（作る前）のに承認を止める問いが、1 枚に入りきらず次の回に回った物（点検の知らせに出す）。
  state.nextStopping = sheet.deferred.filter(item => item.now && item.stops).map(item => item.id);
  // 参考の図（「図で全体を見る」）: その人の絵（myFigures）に出ていない図の全部（まとまりに結ばない図を含む）。準備中のまとまりの図は出さない。
  // 回答用紙の md・問いの数・目安の分には入れない（答えなくてよい。版も変わらない）。図は全員に必ず絵として出し、伏せた文に当たるセルの
  // 文だけを替える（「絵で確かめる」の絵 myFigures は替えない。前の版のまま）。
  const references = redactFigures(figures.filter(figure => !myFigures.includes(figure) && !heldBy(holds, figure.units)), figureTextMatcher(state.hiddenTexts, visibleNames), redraw);
  return { ...sheet, figures: myFigures, references, held: heldInfo, preparing: false, words: ownWordRows(model, verified, answerer.name) };
}

// 回答の画面のデータ（file の控えの画面に埋める物。見立て ai・rec を含む）と、絵（SVG つき）。純粋な関数。
/**
 * 回答用紙の版（12 桁）: 回答用紙の md と、答えの後に出す伏せた行の文（md には出さない）から作る sha256 の頭 12 桁。
 * 人が画面で見る文（md の行と、答えの後に出す伏せた行の文）のどれかが変われば版が変わり、前の版の書き出しの取り込みと、
 * board の見立ての返しを断る（人が見た文と今の正本の文が違う印を数えない）。答えの後に出す伏せた行が無い用紙は md だけから作る。
 */
function sheetVersion(sheet) {
  const opened = sheet.data.ai.filter(row => row.hidden && typeof row.rowText === 'string').map(row => [row.id, row.rowText]);
  return sha256(opened.length ? `${sheet.text}\u0000${JSON.stringify(opened)}` : sheet.text).slice(0, 12);
}

function answerPageParts(answerer, sheet, version, model) {
  const figures = sheet.figures.map((figure, index) => ({ n: index + 1, name: figure.name, title: `絵 ${index + 1}. ${figure.title}`, ui: figure.kind === 'screen' ? figure.screens[0] ?? null : null, svg: inlineSvg(figure, `絵 ${figure.name}`) }));
  // 参考の図（refs）: 番号は絵（figs）の続き。全部を絵として出す。セルの文を替えた絵（replaced がある物）は、替えた後の SVG を raw に持つ
  // （board はこの SVG を返す。表示/図/ のファイルは替える前の絵）。替えた元の文と伏せた文は、頁・データに入れない。
  const references = (sheet.references ?? []).map(({ figure, replaced }, index) => ({
    n: figures.length + index + 1, name: figure.name, title: figure.title, svg: inlineSvg(figure, `絵 ${figure.name}`), ...(replaced.length ? { raw: finish(figure.svg) } : {}),
  }));
  const redactions = (sheet.references ?? []).flatMap(({ figure, replaced }) => replaced.map(entry => ({ figure: figure.name, ...entry })));
  const screens = Object.fromEntries(figures.filter(figure => figure.ui).map(figure => [figure.ui, figure.n]));
  const firstUi = value => (/[A-Z]+-\d+/.exec(String(value)) ?? [null])[0];
  const edges = model.screenTransitions
    .map(row => ({ from: row.initial ? 'start' : firstUi(row.from) ?? 'start', to: firstUi(row.to) ?? 'start', op: row.action }))
    .filter(edge => (edge.from === 'start' || screens[edge.from]) && (edge.to === 'start' || screens[edge.to]));
  const data = {
    // 答える人の表の名前（「分からない」の続きの「誰が決めるか」の候補）。
    people: model.answerers.map(entry => entry.name),
    person: answerer.name, version, sheet: `回答用紙-${safeFileBase(answerer.name)}.md`, title: `回答 — ${answerer.name}`, head: sheet.head,
    figs: figures.map(({ svg, ...rest }) => rest), notes: sheet.data.notes, screens, edges, reqs: [], qs: sheet.data.qs, ai: sheet.data.ai,
    // 図で全体を見る（答えなくてよい）。figs に出ていない図の全部。セルの文を 1 つでも替えた時だけ、節の冒頭に出す 1 文（refsNote）を持つ。
    refs: references.map(({ svg, raw, ...rest }) => rest), refsTitle: REFERENCE_FIGURES_TITLE, ...(redactions.length ? { refsNote: FIGURE_REDACTED_NOTE } : {}),
    aiNotes: ['◆ の行は重い前提です。印が付くまで、その行に関わるまとまりを作り始めません。', '◆ の無い行は、印が無ければ「確かめていない」と数えます。'],
    next: sheet.nextText || '無し', nextCount: sheet.deferred.length, nextTitle: `次に聞くこと（${sheet.deferred.length} 件。今は答えなくてよい）`, proto: '', protoTitle: '', gloss: sheet.data.gloss,
  };
  // 準備中の画面（board の回答の頁も、問い・書き出しの口を出さずにこの文だけを出す。requirements-answer-page.js）。
  // 問い・印の行・絵ごとの指紋（12 桁）。書き出しが写し、取り込みが、用紙の全体の版が変わった時に、今の指紋と 1 件ずつ照らす。
  // 問い: 問いの文・候補の文と並び・あわせて聞く未決・その問いの答えの後に出す伏せた行の文・軽い問いに出した AI のおすすめ
  // （「AI のおすすめでよい」の答えを、本人が見ていないおすすめに結ばない）。印の行: 画面に出した行の文（出どころ・本文を含む）。
  // 絵: 絵の中身（鍵は画面に出した題。絵の番号が変わっても、中身が同じ絵は合う）。
  const print = value => sha256(JSON.stringify(value)).slice(0, 12);
  data.prints = {
    qs: Object.fromEntries(sheet.data.qs.map(question => [question.id, print(['q', question.id, question.kind, question.heavy, question.text, question.cands.map(choice => [choice.label, choice.text]), question.also,
      sheet.data.ai.filter(row => row.hidden && (row.after ?? []).includes(question.id)).map(row => [row.id, row.rowText ?? null]),
      // 困ることを分けて見せる問い（【名前】値の並びがある問い）と骨子の直しの問い: 人が見た値（困ること）も入れる。ほかの問いの指紋は変えない。
      ...(question.amend || question.troubleParts ? [question.trouble] : []), ...(question.rec ? [{ rec: question.rec }] : [])])])),
    marks: Object.fromEntries(sheet.data.ai.filter(row => row.markable).map(row => [row.id, print(['m', row.id, row.heavy, row.text])])),
    figs: Object.fromEntries(figures.map(figure => [figure.title, print(['f', figure.svg])])),
  };
  // この人が書いた 1 文をそのまま使った行（読むだけ。印は要らない。ある時だけ持つ）。
  if (sheet.words?.length) data.words = { title: OWN_WORDS_LABEL, note: 'あなたが書いた文を、1 字も変えずに決まりにした行です。あなたの「そのとおり」と数えています。違う時は、ほかに気づいたこと に書いてください。', rows: sheet.words };
  if (sheet.preparing) data.preparing = { total: sheet.held.total, questions: sheet.held.questions, request: PREPARING_REQUEST, lines: sheet.head.slice(1) };
  // figures は頁に埋める絵（figs の後ろに参考の図。n の順）。redactions は替えたセル（測る時と試験が読む。頁・データ・作った記録には入れない）。
  return { data, figures: [...figures, ...references], redactions };
}

function answerPage({ data, figures }) {
  const templates = figures.map(figure => `<template id="fig-${figure.n}">${figure.svg}</template>`).join('\n');
  // 雛形の差し込みは 1 回で置き換える（差し込んだ中身に @@DATA@@ などがあっても、もう一度置き換えない）。
  const slots = { TITLE: () => html(data.title), FIGS: () => templates, DATA: () => scriptJson(data), STYLE: () => ANSWER_PAGE_ASSETS.style, SCRIPT: () => ANSWER_PAGE_ASSETS.script };
  const page = ANSWER_PAGE_TEMPLATE.replace(/@@(TITLE|FIGS|DATA|STYLE|SCRIPT)@@/g, (match, name) => slots[name]());
  if (!page.includes(`content="${ANSWER_PAGE_CSP}"`)) throw new Error('回答の画面の雛形に CSP の meta が無い。');
  return finish(page);
}

// ---- 承認の 1 枚 ----

function afterApprovalSection(files, model) {
  const product = model.documents.find(document => document.part === '製品');
  const source = product && files.find(file => file.path === product.path);
  if (!source) return null;
  const lines = source.text.replaceAll('\r\n', '\n').split('\n');
  const start = lines.findIndex(line => AFTER_APPROVAL_HEADING.test(line));
  if (start < 0) return null;
  let end = lines.findIndex((line, index) => index > start && /^#{1,2}\s/.test(line));
  if (end < 0) end = lines.length;
  return { heading: lines[start].replace(/^##\s+/, ''), body: lines.slice(start + 1, end).join('\n').trim(), document: product.path };
}

// 照合の通った取り込みの節の答え（答えの列が空でない行）を、まとまりごとに、board の受領あり（取り込みの記録に receipt がある）と
// 控えの道（file）に分けて数える。行の ID が未決なら issueUnits、ほかは unitsOf でまとまりを決める。ID の無い行（絵・たどった道）は数えない。
// 取り込みの記録が読めない時は数えない（点検が answer-import-changed で止める）。
function screenAnswerCounts(model, files, recordText, verified) {
  const counts = new Map();
  if (recordText === null || !verified.length) return counts;
  let record;
  try { record = parseAnswerImportRecord(recordText); } catch { return counts; }
  const textOfPath = new Map(files.map(file => [file.path, file.text]));
  for (const section of verified) {
    const heading = answerImportSections(textOfPath.get(section.document) ?? '').find(entry => entry.start === section.start)?.heading;
    const entry = record.sections.find(candidate => candidate.document === section.document && candidate.heading === heading);
    if (!entry) continue;
    const road = typeof entry.receipt === 'string' && entry.receipt !== '' ? 'board' : 'file';
    for (const answer of model.answers) {
      if (answer.document !== section.document || answer.line < section.start || answer.line > section.end || blank(answer.answer)) continue;
      const linked = kindOf(answer.id) === 'ISS' ? issueUnits(model, answer.id) : unitsOf(model, answer.id);
      // どのまとまりにも結ばれていない問い・行（全体に関わる未決・観点）への答えは、承認の止めと同じく、全部のまとまりに数える。
      const units = linked.length ? linked : model.units.map(unit => unit.name);
      const person = String(answer.answeredBy ?? '').trim();
      for (const unit of new Set(units)) {
        if (!counts.has(unit)) counts.set(unit, { board: 0, file: 0, people: { all: new Set(), board: new Set(), file: new Set() } });
        const counted = counts.get(unit);
        counted[road] += 1;
        if (person) { counted.people.all.add(person); counted.people[road].add(person); }
      }
    }
  }
  return counts;
}

/** 取り込んだ答えを、答えた人の数にする（全部・ファイルで・board で）。 */
const screenPeopleOf = counted => ({ all: counted?.people?.all.size ?? 0, file: counted?.people?.file.size ?? 0, board: counted?.people?.board.size ?? 0 });
/** 承認の 1 枚の、取り込んだ答えの数の行。 */
export const screenAnswerLine = people => `取り込んだ答え: ${people.all} 人分（ファイルで ${people.file}・board で ${people.board}）`;

// 承認できる時の「この承認で決まること」: 決まりの横に元と受入条件の中身を置き、承認の受領証が一緒に固定する製品全体の決まり
// （非機能の値・範囲・目標）も出す（承認する人が、読んでいない物まで承認した事にしない）。
function decidedBlocks({ model, requirements, rules, unproven, verified, handed }) {
  const people = exportPeople(model, verified);
  // 書いた本人に任せた行は、元の後ろに、任せた人が「分からない」とした事を添える。
  const passedBy = new Map(handed.map(row => [row.id, `（${row.asked.map(entry => entry.person ?? '担当の人').join('・')}は「分からない」とし、書いた本人に任せた）`]));
  const originText = (list, definition, open) => `${originLine(list, definition, open)}${passedBy.get(definition.id) ?? ''}`;
  const acceptanceOf = (id, column) => (model.incoming[id] ?? []).filter(entry => kindOf(entry.id) === 'AC' && entry.column === column).map(entry => model.definitions[entry.id]).filter(Boolean);
  const ruleText = definition => { const note = textOf(definition.columns?.['説明']); return note && note !== '—' ? `${definition.name}（AI の説明: ${note}）` : definition.name; };
  const listed = new Set(rules.flatMap(rule => acceptanceOf(rule.id, '決まり').map(row => row.id)));
  const table = (header, rows) => (rows.length ? [{ table: { header, rows } }] : []);
  const open = definition => !CLOSED_ROW.test(definition.status ?? '');
  const all = Object.values(model.definitions).filter(open).sort((a, b) => compareIds(a.id, b.id));
  const valueText = definition => textOf(definition.columns?.['値']) ?? `（まだ決まっていない。${linkedIssueIds(model, definition.id).join('、') || '問いが無い'} の答えを待つ）`;
  const scope = model.tables.filter(entry => entry.section.h2 === '範囲' && entry.header.includes('作る・作らない'))
    .flatMap(entry => entry.rows.map(row => row.cells.map(cell => String(cell ?? '').trim())).map(cells => ({ name: cells[entry.header.indexOf('範囲')], make: cells[entry.header.indexOf('作る・作らない')] }))).filter(row => row.name && row.make);
  const notMade = scope.filter(row => row.make !== '作る').map(row => (row.make === '作らない' ? row.name : `${row.name}（${row.make}）`)).join('、');
  const goals = all.filter(definition => definition.kind === 'G');
  const productRules = all.filter(definition => definition.kind === 'BR' && !unitsOf(model, definition.id).length);
  return [
    ...table(['要求', 'ID', 'もと', '決まりに結ばない受入条件'], requirements.map(definition => [definition.name, definition.id, originText(people, definition, unproven), join_(acceptanceOf(definition.id, '要求').filter(row => !listed.has(row.id)).map(acceptanceText))])),
    ...table(['業務の決まり', 'ID', 'もと', 'こう動けば受け入れる（受入条件）'], rules.map(definition => [ruleText(definition), definition.id, originText(people, definition, unproven), join_(acceptanceOf(definition.id, '決まり').map(acceptanceText))])),
    { h: 3, text: PRODUCT_WIDE_LABEL },
    { p: '承認すると、この製品全体の決まりも一緒に決まります。' },
    ...(notMade ? [{ p: `作らない物: ${notMade}` }] : []),
    ...table(['決めること', 'ID', '決めた中身', 'もと'], [...productRules.map(definition => ['業務の決まり', definition.id, ruleText(definition), originText(people, definition, unproven)]),
      ...all.filter(definition => definition.kind === 'NF').map(definition => [definition.name, definition.id, valueText(definition), originText(people, definition, unproven)])]),
    ...table(['目標', 'ID', '測り方', 'もと'], goals.map(definition => [definition.name, definition.id, textOf(definition.columns?.['測り方']) ?? '—', originText(people, definition, unproven)])),
  ];
}

// 承認の 1 枚の「承認できるか」と数は、承認のコマンド（requirements-approval.mjs の requirementApprovalStatus）と同じ関数で数える:
// 止める物は approvalBlockers（照合の通った画面の取り込み verified を渡す）、取り込みの照合の失敗は IMPORT_INTEGRITY_CODES。
function approvalBlocks(model, unit, figures, files, screenAnswers = { board: 0, file: 0 }, { verified = [], importErrors = [], hiddenIds = new Set(), hiddenTexts = [], redraw = null, base = null, briefAmendStops = [] } = {}) {
  // まとまりに結ばない絵（units が空。雛形の「今とこれから」の表は関連の列を持たない）は、製品全体の絵として、どのまとまりの 1 枚にも出す。
  // 並びは絵の作る順（今とこれから → 状態 → 画面の移り変わり → 画面）のまま。
  const unitFigures = figures.filter(figure => figure.units.length === 0 || figure.units.includes(unit.name));
  const figureRedactions = [], redrawn = [];
  const blockers = approvalBlockers({ model, verified, unit: unit.name });
  const integrity = importErrors.filter(error => IMPORT_INTEGRITY_CODES.includes(error.code));
  const stopping = blockers.stopping.map(entry => issueOf(model, entry.id)).filter(Boolean);
  // 承認の列が読めない未決（このまとまりに及ぶ物と、どのまとまりにも及ばない物）。止めない とは数えず、承認を止める。
  const unreadable = blockers.unreadable.map(entry => issueOf(model, entry.id)).filter(Boolean);
  const heavyIssues = blockers.heavyWithoutScreen;
  // 確かめていない行: 印の無い重い前提（AI が足した重い行と、画面の答えの無い重い例。会話で聞いた答えも数えない）と、確かめていない軽い行。
  const rowOf = id => {
    const example = model.examples.find(row => row.id === id);
    if (example) return { id, kind: 'EX', text: example.scene, source: example.columns['出どころ'] };
    const definition = model.definitions[id];
    return { id, kind: definition.kind, text: definition.name, source: definition.source };
  };
  const byKind = (a, b) => Number(a.kind === 'EX') - Number(b.kind === 'EX') || compareIds(a.id, b.id);
  const heavy = blockers.unmarkedHeavy.map(entry => rowOf(entry.id));
  const light = blockers.lightUnconfirmed.map(rowOf);
  const unconfirmed = [...heavy, ...light].sort(byKind);
  // 目標は回答の画面で聞かないので、軽い行の数に入らない。承認する人が読む所で、AI の案の数を言う。
  const aiGoals = Object.values(model.definitions).filter(definition => definition.kind === 'G' && !CLOSED_ROW.test(definition.status ?? '') && isAiAdded(definition.source)).length;
  const stoppingIds = new Set(stopping.map(issue => issue.id));
  // まだ答えの無い問いの範囲は、承認の止め（approvalBlockers）と同じ: このまとまりに及ぶ物と、どのまとまりにも結ばない物
  // （製品全体の物。全部のまとまりに及ぶ）。承認の列がこのまとまりを止める物も入れる。
  const reachesUnit = units => !units.length || units.includes(unit.name);
  const openIssues = model.issues.filter(issue => isOpenIssue(issue) && (stoppingIds.has(issue.id) || reachesUnit(issueUnits(model, issue.id))));
  const openExamples = model.examples.filter(example => !example.answer.answered && reachesUnit(unitsOf(model, example.id)));
  const requirements = unit.requirements.map(id => model.definitions[id]).filter(definition => definition && !CLOSED_ROW.test(definition.status ?? ''));
  // このまとまりの文書の決まりと、02-全体に関わること に書いた決まりのうちこのまとまりの要求に結ぶ物（承認を止める範囲と同じ）。
  const allRules = Object.values(model.definitions).filter(definition => definition.kind === 'BR' && (unit.definitions.includes(definition.id) || unitsOf(model, definition.id).includes(unit.name))).sort((a, b) => compareIds(a.id, b.id));
  const [rules, closedRules] = [allRules.filter(definition => !CLOSED_ROW.test(definition.status ?? '')), allRules.filter(definition => CLOSED_ROW.test(definition.status ?? ''))];
  // 受入条件がまだ無い要求・業務の決まり（点検が「まだ書けない」として失敗にしなかった物）。
  const pendingRows = [...requirements.filter(definition => !(model.incoming[definition.id] ?? []).some(entry => kindOf(entry.id) === 'AC' && entry.column === '要求')),
    ...rules.filter(definition => !CLOSED_ROW.test(definition.status ?? '') && !(model.incoming[definition.id] ?? []).some(entry => kindOf(entry.id) === 'AC' && entry.column === '決まり'))]
    .map(definition => ({ id: definition.id, pending: acceptancePending(model, definition.id) })).filter(row => row.pending);
  const pendingNotStopping = pendingRows.filter(row => !row.pending.stopping.length);
  // 承認も止める点検の失敗（聞いてよいかを確かめていない答える人・題が書き換わった答え）。
  const binding = importErrors.filter(error => APPROVAL_STOPPING_CHECK_CODES.includes(error.code));
  const canApprove = blockers.canApprove && !integrity.length && !binding.length && !briefAmendStops.length;
  const ids = list => (list.length ? `（${list.map(entry => entry.id).join('、')}）` : '');
  // 開いた重い未決の答えで中身が決まる行: 承認できない間は、回答用紙で伏せた行（答える人ごとの用紙の伏せた行の和）だけを伏せ、
  // ほかは中身に「答え待ち・AI の仮」と添えて出す（承認の 1 枚の伏せ。依頼・合意・不採用の行も読める）。承認できる時は伏せない。
  const wordRows = ownWordRows(model, verified).filter(row => { const units = unitsOf(model, row.id); return !units.length || units.includes(unit.name); });
  // 1 つの答えから作った行は、書いた全文を 1 回だけ出して、行の ID をまとめる。
  const wordGroups = [...Map.groupBy(wordRows, row => JSON.stringify([row.person, row.place, row.full])).values()];
  const handed = handedBackRows(model, verified).filter(row => { const units = unitsOf(model, row.id); return !units.length || units.includes(unit.name); });
  // ？ の横に書いた文は、任せた行の表に全文が出るので、「言い換えて入れた」の表には重ねない（言い換えではない）。
  const passedNotes = new Set(handed.flatMap(row => row.asked.map(entry => JSON.stringify([entry.exportSha, `${row.id} の印の補足`]))));
  const leftOut = leftOutWords(model, verified);
  // 言い換えて入れた文は、入れた行がこのまとまり（か、どのまとまりにも入らない所）にある物を並べる。ほかのまとまりだけに入れた物は、件数と ID を言う。
  const reworded = rewordedWords(model, verified).filter(row => !(passedNotes.has(JSON.stringify([row.exportSha, row.place])) && row.rows.every(({ id }) => row.place === `${id} の印の補足`))).map(row => ({ ...row, here: row.rows.some(({ id }) => { const units = unitsOf(model, id); return !units.length || units.includes(unit.name); }) }));
  const [rewordedAll, rewordedElsewhere] = [reworded.filter(row => row.here), reworded.filter(row => !row.here)];
  // 決まりや画面・データの行に入れた物（意味を見比べる物）と、問いの行だけに結んだ物（問いごとに 1 行にまとめる）を分ける。
  const [rewordedHere, onQuestions] = [rewordedAll.filter(row => row.rows.some(({ id }) => !issueOf(model, id))), rewordedAll.filter(row => row.rows.every(({ id }) => issueOf(model, id)))];
  const rowText = (id, text) => {
    const waits = openHeavyIssues(model, id);
    if (!waits.length) return text;
    return canApprove || !hiddenIds.has(id) ? `${text}（${waits.map(issue => issue.id).join('、')} の答え待ち・AI の仮）` : `（${HIDDEN_TEXT}）`;
  };
  const questionWords = uniqueSorted(onQuestions.flatMap(row => row.rows.map(({ id }) => id)), compareIds).map(id => [rowText(id, shownQuestionTitle(issueOf(model, id).title)), id, onQuestions.filter(row => row.rows.some(entry => entry.id === id)).map(row => `${row.sentence}（${row.person ?? '—'}）`).join(' ／ ')]);
  // 状態が合意でも、照合の通った画面の印 ○ が無い重い行（印の無い重い前提）は、状態の列にそう添える（承認する人が読み違えない）。
  const unmarkedIds = new Set(blockers.unmarkedHeavy.map(entry => entry.id));
  const statusText = definition => (definition.status === CONFIRMED && unmarkedIds.has(definition.id) ? `${CONFIRMED}（画面で確かめていない）` : definition.status ?? '—');
  const after = afterApprovalSection(files, model);
  const blocks = [
    { h: 1, text: `承認の 1 枚 — ${unit.name}` },
    { p: `承認する人が、回答の画面の答えが揃った後に読む 1 枚です。詳しくは正本の ${unit.path ?? '—'} にあります。${unitFigures.length ? '答える前でも、下の「絵」は見て構いません。' : ''}` },
    { h: 2, text: '承認できるか' },
    { p: canApprove ? '承認できます。' : 'まだ承認できません。' },
    { ul: [
      // 雛形の残り・非機能の観点・答える人の無い未決（templateGaps。ある時だけ行を出す。1 件でもあれば承認できない）。
      ...(blockers.templateRows.length ? [`雛形の「未確定」のままの行・節: ${blockers.templateRows.length} 件（AI が中身で埋めるか消すまで、承認できません）`] : []),
      ...(blockers.uncoveredAspects.length ? [`覆っていない非機能の観点: ${blockers.uncoveredAspects.length} 件${ids(blockers.uncoveredAspects)}（値・「該当なし（理由）」・未決のどれかが入るまで、承認できません）`] : []),
      ...(blockers.heavyAspectProvisional.length ? [`AI の仮の答えを置いた重い非機能の観点: ${blockers.heavyAspectProvisional.length} 件${ids(blockers.heavyAspectProvisional)}（未決にして答える人に聞くまで、承認できません）`] : []),
      ...(blockers.answererMissing.length ? [`答える人が決まっていない未決: ${blockers.answererMissing.length} 件${ids(blockers.answererMissing)}`] : []),
      // 画面があるのに画面の移り変わりの行が無い（ある時だけ行を出す。AI が表を書くまで承認できない）。
      ...(blockers.screenTransitionsMissing.length ? [`画面の移り変わりの表に行が無い: 画面 ${blockers.screenTransitionsMissing.length} 件${ids(blockers.screenTransitionsMissing)}（AI が 21-機能と画面 に書くまで、承認できません。次の手: AI に「${SCREEN_TRANSITIONS_REQUEST}」と伝える）`] : []),
      // 中身が 0 件（目標・要求・受入条件）と、機能とデータの対応の列の誤り（ある時だけ行を出す。1 件でもあれば承認できない）。
      ...blockers.emptyScope.map(gap => `${gap.detail}。直すまで、承認できません。次の手: ${SCOPE_GAP_STEPS[gap.code]}`),
      `答えの無い「作り始めるのを止める」未決: ${stopping.length} 件${ids(stopping)}`,
      `承認の列が読めない未決: ${unreadable.length} 件${unreadable.length ? `（${unreadable.map(issue => `${issue.id}「${issue.approval.text || '空'}」`).join('、')}。「止める（まとまり名）」「止める（全部）」「止めない」のどれかに直すまで、承認できません）` : ''}`,
      `画面からの答えが無い重い問い: ${heavyIssues.length} 件${ids(heavyIssues)}${heavyIssues.length ? '（会話で聞いた答えは数えません。回答の画面で本人に確かめます）' : ''}`,
      `印の無い重い前提（◆）: ${heavy.length} 件${ids(heavy)}${heavy.some(row => row.kind === 'EX') ? '（会話で聞いた例の答えは数えません。回答の画面で本人に確かめます）' : ''}`,
      // 後で決める重い問いと、止めるにした軽い未決は、ある時だけ行を出す。
      ...(blockers.unlinkedWords.length ? [`行き先の無い、人が書いた文: ${blockers.unlinkedWords.length} 件（答えた人が画面に書いた文のうち、どの行に入れたか、入れない理由は何かを AI がまだ書いていない物。書くまで承認できません。中身は点検の結果にあります）`] : []),
      ...(blockers.waitingMarks.length ? [`名指しした人の印を待つ行: ${blockers.waitingMarks.length} 件${ids(blockers.waitingMarks)}（「分からない」の印で聞くように書かれた人が、その人の回答の画面で印を付けるまで、承認できません）`] : []),
      ...(blockers.laterUnconfirmed.length ? [`後で決めてよいかを確かめていない重い問い: ${blockers.laterUnconfirmed.length} 件${ids(blockers.laterUnconfirmed)}（答える人の回答の画面で、問いの答えか、「決めてよい」の ○ をもらうまで、承認できません）`] : []),
      `確かめていない軽い行: ${light.length} 件${ids(light)}（承認を止めませんが、AI の案のまま進みます）`,
      ...(canApprove && aiGoals ? [`目標のうち AI の案: ${aiGoals} 件（回答の画面では聞いていません。「${PRODUCT_WIDE_LABEL}」の目標の表で確かめてください）`] : []),
      ...(blockers.lightStopping.length ? [`承認を止めるにした軽い未決: ${blockers.lightStopping.length} 件（${blockers.lightStopping.join('、')}。重さの判定では軽い問いです。止めるのは、重い問いか、答えた人が作る前に決めたいと書いた問いだけにします）`] : []),
      ...binding.map(approvalStopLine),
      ...blockers.answeredValueMissing.map(row => `承認の前に直す事: ${row.detail}`),
      ...briefAmendStops,
      // 件数と code は出さない（中身は点検の結果にある。取り込みの記録の壊れ方で承認の 1 枚が揺れないようにする）。
      `回答の記録の取り込みの照合: ${integrity.length ? '失敗があります（点検の結果の answer-import-* を直すまで、承認できません）' : '失敗はありません'}`,
      `受入条件がまだ無い要求・業務の決まり: ${pendingRows.length} 件${pendingRows.length ? `（${pendingRows.map(row => row.id).join('、')}）` : ''}${pendingNotStopping.length ? `。うち ${pendingNotStopping.length} 件（${pendingNotStopping.map(row => row.id).join('、')}）は承認を止めない未決を待つので、受入条件が無いまま承認になります` : ''}`,
      // 人の数で言う（答えの行の数は、画面の作りで変わるので出さない）。数えるのは、照合の通った取り込みだけ。
      screenAnswerLine(screenPeopleOf(screenAnswers)),
    ] },
    { h: 2, text: `この承認で決まること（要求 ${requirements.length} 件・業務の決まり ${rules.length} 件）` },
    // 要求の表も、業務の決まり・AI が足した行と同じ伏せを通す（まだ承認できない間は、答え待ちの要求の文を出さない）。
    // 承認できる時は、行の元（本人の答え・依頼・AI の案）と受入条件の中身も並べる。それまでは、答える前の人に AI の案を見せないように出さない。
    ...(canApprove ? decidedBlocks({ model, requirements, rules, verified, handed, unproven: new Set([...blockers.lightUnconfirmed, ...blockers.unmarkedHeavy.map(entry => entry.id)]) }) : [
    { table: { header: ['要求', 'ID', '状態', '受入条件'], rows: requirements.map(definition => [rowText(definition.id, definition.name), definition.id, statusText(definition), join_((model.incoming[definition.id] ?? []).filter(entry => kindOf(entry.id) === 'AC').map(entry => entry.id))]) } },
    { table: { header: ['業務の決まり', 'ID', '状態'], rows: rules.map(definition => [rowText(definition.id, definition.name), definition.id, statusText(definition)]) } },
    { p: `${PRODUCT_WIDE_LABEL}（見られる範囲・費用・残す期間・作らない物など）と、受入条件の中身は、承認できるようになった時に、ここに出します。` }]),
    ...(closedRules.length ? [{ p: `採らないと決めた決まり（${closedRules.length} 件。作りません）: ${closedRules.map(definition => `${rowText(definition.id, definition.name)}〔${definition.id}〕`).join(' ／ ')}` }] : []),
    // 人が画面に書いた 1 文を、そのまま行の文にした行（その人の ○ と数えた物）。行の横に、書いた人と書いた全文を出す。
    ...(wordRows.length ? [{ h: 3, text: `${OWN_WORDS_LABEL}（${wordRows.length} 件）` },
      { p: '答えた人が回答の画面に書いた文を、1 字も変えずに行の文にした物です。その人の「そのとおり」と数えています。書いた全文と、そこから作った行を並べます。' },
      { table: { header: ['書いた全文', '書いた人', '書いた所', 'そのまま使った行'], rows: wordGroups.map(rows => [rows[0].full, rows[0].person, rows[0].place, rows.map(row => row.id).join('、')]) } }] : []),
    ...(handed.length ? [{ h: 3, text: `${HANDED_BACK_LABEL}（${handed.length} 件）` },
      { p: '回答の画面で行を見た人が「分からない」と答え、その文を書いた本人に任せた行です。本人が書いた文を、本人の確かめと数えています。任せた人は、中身を確かめていません。ほかの人が確かめるべき物があれば、承認する前に AI に言ってください。' },
      { table: { header: ['行の文', 'ID', '書いた人', '書いた全文', '任せた人の言葉'], rows: handed.map(row => [rowText(row.id, row.text), row.id, `${row.person}（${row.place}）`, row.full, row.asked.map(entry => `${entry.person ?? '—'}: ${entry.said}`).join(' ／ ')]) } }] : []),
    // 人が書いた文のうち、AI が理由だけを書いて、どの行にも入れなかった物（承認する人が、落とした文を理由と並べて読む）。
    ...(leftOut.length ? [{ h: 3, text: `${LEFT_OUT_LABEL}（${leftOut.length} 件）` },
      { p: '答えた人が回答の画面に書いた文のうち、AI が、決まりに入れないと判断した物の全部です。理由がおかしい物があれば、承認する前に AI に言ってください。' },
      { table: { header: ['書いた文', '書いた人', '書いた所', '入れない理由'], rows: leftOut.map(row => [row.sentence, row.person ?? '—', row.place, row.reason]) } }] : []),
    // 人が書いた文のうち、AI が「入れた行」の ID を書いたが、その行に文がそのまま入っていない物（言い換えて意味が変わっていないかを、人が見比べる）。
    ...(rewordedHere.length || rewordedElsewhere.length ? [{ h: 3, text: `${REWORDED_LABEL}（${rewordedHere.length} 件）` },
      { p: `答えた人が回答の画面に書いた文と、AI がそれを入れたという行の文です。意味が変わっている物や、関係の無い行に入れた物があれば、承認する前に AI に言ってください。${rewordedElsewhere.length ? `ほかのまとまりの行に入れた文が ${rewordedElsewhere.length} 件あります（${[...new Set(rewordedElsewhere.flatMap(row => row.rows.map(({ id }) => id)))].join('、')}）。` : ''}` },
      ...(rewordedHere.length ? [{ table: { header: ['書いた文', '書いた人', '入れた行', 'その行の文'], rows: rewordedHere.map(row => [row.sentence, row.person ?? '—', row.rows.map(({ id }) => labelledId(id)).join('、'), row.rows.map(({ id, text }) => rowText(id, text)).join(' ／ ')]) } }] : [])] : []),
    ...(onQuestions.length ? [{ h: 3, text: `${ON_QUESTIONS_LABEL}（問い ${questionWords.length} 件）` },
      { p: '答えた人が書いた文のうち、AI が、決まりの行でなく、問いの行だけに結んだ物です。決まりに入れるべき文があれば、承認する前に AI に言ってください。' },
      { table: { header: ['問い', 'ID', '書いた文（書いた人）'], rows: questionWords } }] : []),
  ];
  if (unitFigures.length) {
    // まだ承認できない間は、まとまりに結ぶ絵も結ばない絵も、回答用紙で伏せた行の文に当たるセルの文だけを替えた絵を出す（回答の画面の
    // 「図で全体を見る」と同じ替え方。伏せた文は、答える人の全員の分の和）。承認できる時は、そのままの絵。
    const shown = canApprove ? unitFigures.map(figure => ({ figure, replaced: [] })) : redactFigures(unitFigures, figureTextMatcher(hiddenTexts, visibleNamesOf(model, hiddenIds)), redraw);
    blocks.push({ h: 2, text: `絵（${unitFigures.length} 枚）` }, { p: APPROVAL_FIGURE_NOTE });
    if (shown.some(entry => entry.replaced.length)) blocks.push({ p: `${FIGURE_REDACTED_NOTE}。` });
    // 替えた絵は、md が指せるように別の名前のファイルにも書く（HTML は同じ絵を埋める。md と HTML で絵が同じになる）。
    shown.forEach(({ figure, replaced }, index) => {
      const file = replaced.length ? `${APPROVAL_REDACTED_PREFIX}${base ?? safeFileBase(unit.name)}-${figure.name}` : null;
      if (file) redrawn.push({ file, svg: figure.svg });
      blocks.push({ figure, n: index + 1, ...(file ? { file } : {}) });
    });
    figureRedactions.push(...shown.flatMap(({ figure, replaced }) => replaced.map(entry => ({ figure: figure.name, ...entry }))));
  }
  blocks.push({ h: 2, text: `AI が足したことのうち、確かめていないこと（${unconfirmed.length} 件。確かめた物は出しません）` },
    { p: '承認すると、これも「決まったこと」になります。◆ は重い前提です。◆ の行は、画面で印か答えをもらうまで承認できません（会話で聞いた重い例の答えも、ここに入ります）。' },
    { table: { header: ['行', 'ID', '重さ', '出どころ'], rows: unconfirmed.map(row => [rowText(row.id, row.text), row.id, rowWeight(model, row.id).heavy ? '◆ 重い' : '軽い', shownSource(row.source) ?? '—']) } },
    { h: 2, text: `まだ答えの無い問い（${openIssues.length + openExamples.length} 件）` },
    { ul: [`未決: ${openIssues.length} 件（うち承認を止める物 ${stopping.length} 件）`, `確かめる例: ${openExamples.length} 件`] });
  // 1 件ずつの中身（件数だけにしない。承認する人が、決まっていない問いを読んでから承認する）。行の数は見出しの件数と同じ。
  const laterIds = new Set(blockers.laterUnconfirmed.map(entry => entry.id));
  const unreadableIds = new Set(unreadable.map(issue => issue.id));
  const stopsText = issue => {
    if (stoppingIds.has(issue.id)) return issue.approval.text;
    if (unreadableIds.has(issue.id)) return `読めない（${issue.approval.text || '空'}。直すまで承認できません）`;
    const text = issue.approval.text || '—';
    return laterIds.has(issue.id) ? `${text}（後で決めてよいかを、答える人が確かめるまで承認できません）` : text;
  };
  // 決まるまでの扱いを、答える人が自分で選んだか書いた物（後で決めると答えた時の扱い・「（それまでは、…）」の候補）だけは、案と言わない。
  const answeredDeferrals = canApprove ? screenDeferrals(model, verified) : new Map();
  const handlingText = issue => { const text = deferralHandling(issue); return text === '—' || splitRestHandlingChosen(model, verified, issue) || deferralState(issue, answeredDeferrals.get(issue.id) ?? null).counts ? text : `${text}（AI か道具の案）`; };
  // 承認できる時は、決まるまでの扱いも出す（答えの無いまま作り始める物を、承認する人が読んでから承認する）。まだ承認できない間は、答える前の人に AI の案を見せない。
  if (openIssues.length && canApprove) blocks.push({ p: '承認すると、答えが決まるまで「決まるまでの扱い」で作り始めます。「（AI か道具の案）」と書いた扱いは、誰も確かめていません。' });
  if (openIssues.length) blocks.push({ table: { header: ['問い', 'ID', '答える人', '決める時', '承認を止めるか', ...(canApprove ? ['決まるまでの扱い'] : [])],
    rows: openIssues.map(issue => [shownQuestionTitle(issue.title), issue.id, issue.answerer.name ?? (issue.answerer.text || '—'), issue.when ?? '—', stopsText(issue), ...(canApprove ? [handlingText(issue)] : [])]) } });
  if (openExamples.length) blocks.push({ table: { header: ['確かめる例', 'ID', '答える人'],
    rows: openExamples.map(example => [example.scene, example.id, example.answerer.name ?? (example.answerer.text || '—')]) } });
  // 後で決める重い問い: 1 件ずつ、決める人・いつまでに（決める時）・それまでの扱い（仮の答えの列）と、答える人が確かめたかを出す。
  const deferredHeavy = openIssues.filter(issue => isDeferredHeavyIssue(model, issue));
  // その問いの答えを待つ、値の空の重い観点の行（承認する人が、どの観点が決まっていないまま進むかを読む）。
  const waitingRowsText = issue => { const rows = Object.values(model.definitions).filter(definition => isHollowHeavyRow(model, definition) && linkedIssueIds(model, definition.id).includes(issue.id));
    return rows.length ? `（この答えを待って、まだ決まっていない所: ${rows.map(row => `${row.name}〔${row.id}〕`).join('、')}）` : ''; };
  if (deferredHeavy.length) {
    const deferrals = screenDeferrals(model, verified);
    const confirmedText = issue => {
      if (laterIds.has(issue.id)) return 'まだ確かめていない（確かめるまで承認できません）';
      const deferral = deferrals.get(issue.id);
      return deferral?.ok ? `${deferral.person} が回答の画面で「決まらないまま作り始めてよい」と答えた` : `${issue.answerer.name ?? '答える人'} が回答の画面で「${issue.when ?? '—'}に決めてよい」に ○ を付けた`;
    };
    blocks.push({ h: 2, text: `${DEFERRED_SECTION_TITLE}（${deferredHeavy.length} 件）` },
      { p: '決まらないまま作り始める重い問いです。承認すると、下の「それまでの扱い」で作り始めます。' },
      { table: { header: ['問い', 'ID', '決める人', 'いつまでに', 'それまでの扱い', '本人の確かめ'],
        rows: deferredHeavy.map(issue => [`${shownQuestionTitle(issue.title)}${waitingRowsText(issue)}`, issue.id, issue.decider ?? '—', issue.when ?? '—', deferralHandling(issue), confirmedText(issue)]) } });
  }
  blocks.push(
    { h: 2, text: '承認の後に変える時' });
  if (after) blocks.push({ p: `${after.document} の「${after.heading}」から写しました。` }, { copied: after.body });
  else blocks.push({ p: '製品の文書に「承認した後の変更の扱い」の節がありません。' });
  return { blocks, canApprove, figureRedactions, redrawn };
}

// ---- 一覧の表示 ----

// 要求一覧（md と HTML を同じ組み立てから作る）。要求ごとに定義のある文書へのリンク（「文書」の列）を持ち、
// 業務の決まりと非機能の一覧を別の表で並べる。HTML は script も外のリソースも持たない静的な頁。
function requirementList(model) {
  const blocks = [{ h: 1, text: '要求一覧' }];
  const documentLink = definition => ({ href: `../${definition.document}`, text: definition.document.split('/').pop() });
  const groups = new Map();
  for (const definition of Object.values(model.definitions)) {
    if (definition.kind !== 'REQ') continue;
    const key = definition.unit ?? definition.document;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(definition);
  }
  const order = new Map(model.units.map((unit, index) => [unit.name, index]));
  const keys = [...groups.keys()].sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity) || compareCodePoints(a, b));
  const header = ['要求', 'ID', '種類', '優先度', '段階', '状態', '出どころ', '目標', '未決', '機能', '受入条件', '文書'];
  const counts = new Map();
  const refs = (definition, kind) => join_(definition.references.filter(reference => kindOf(reference.id) === kind).map(reference => reference.id));
  for (const key of keys) {
    blocks.push({ h: 2, text: key });
    const rows = groups.get(key).sort((a, b) => compareIds(a.id, b.id)).map(definition => {
      counts.set(definition.status ?? '—', (counts.get(definition.status ?? '—') ?? 0) + 1);
      const incoming = (kind, column) => join_((model.incoming[definition.id] ?? []).filter(entry => kindOf(entry.id) === kind && (column === undefined || entry.column === column)).map(entry => entry.id));
      return [definition.name, definition.id, definition.columns['種類'], definition.columns['優先度'], definition.columns['段階'], definition.status, definition.source, refs(definition, 'G'), refs(definition, 'ISS'), incoming('FN'), incoming('AC'), documentLink(definition)];
    });
    blocks.push({ table: { header, rows } });
  }
  const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
  blocks.push({ h: 2, text: '数' }, { p: `要求 ${total} 件（${[...counts].sort((a, b) => compareCodePoints(a[0], b[0])).map(([status, count]) => `${status} ${count}`).join('、') || '—'}）。` });
  const ofKind = kind => Object.values(model.definitions).filter(definition => definition.kind === kind).sort((a, b) => compareIds(a.id, b.id));
  blocks.push({ h: 2, text: '業務の決まりの一覧' }, { table: { header: ['決まり', 'ID', 'まとまり', '要求', '状態', '出どころ', '未決', '文書'],
    rows: ofKind('BR').map(definition => [definition.name, definition.id, definition.unit ?? '—', refs(definition, 'REQ'), definition.status, definition.source, refs(definition, 'ISS'), documentLink(definition)]) } });
  blocks.push({ h: 2, text: '非機能の一覧' }, { table: { header: ['決めること', 'ID', '観点', '値', '状態', '出どころ', '未決', '文書'],
    rows: ofKind('NF').map(definition => [definition.name, definition.id, definition.columns['観点'], definition.columns['値'], definition.status, definition.source, refs(definition, 'ISS'), documentLink(definition)]) } });
  return { md: blocksToMarkdown(blocks), html: blocksToHtml('要求一覧', blocks) };
}

// 表示/ からの、案件の根からのパス（docs/product/…）への相対のリンクの宛先。
const viewHref = path => `../../${String(path).replace(/^docs\/product\//, '')}`;
// ID ごとの設計の文書があれば ID をその文書へのリンクにする（md）。無ければ ID のまま。
const designLink = (designPaths, id) => (designPaths.has(id) ? mdLink({ text: id, href: viewHref(designPaths.get(id)) }) : id);

function traceTable(model, testRefs, designs) {
  const incoming = (id, kinds, column) => (model.incoming[id] ?? []).filter(entry => kinds.includes(kindOf(entry.id)) && (column === undefined || entry.column === column)).map(entry => entry.id);
  const unique = values => uniqueSorted(values, compareIds);
  // 設計の文書（ID ごと。新しい文書だけを結ぶ）の ID → パス。
  const designPaths = new Map();
  for (const source of designs?.designs ?? []) { const id = source.fileId ?? source.id; if (id && !designPaths.has(id)) designPaths.set(id, source.path); }
  const linked = ids => join_(ids.map(id => designLink(designPaths, id)));
  // テストの列: 受入条件を指す試験。testRefs の値は試験の名前（文字）か、{ name, path }（要求ごとのテスト仕様の試験。仕様書へのリンク）。
  const testsOf = acceptance => unique(acceptance).flatMap(id => (testRefs && Array.isArray(testRefs[id])
    ? testRefs[id].map(ref => (ref && typeof ref === 'object' && typeof ref.name === 'string' ? (typeof ref.path === 'string' ? mdLink({ text: ref.name, href: viewHref(ref.path) }) : ref.name) : String(ref)))
    : []));
  const lines = ['# 追跡表', '', '要求 → 機能 → 画面（帳票・処理を含む）→ 外部 IF → 受入条件 → テスト の順にたどります。ID ごとの設計の文書がある ID はその文書へのリンクです。テストの列は、要求ごとのテスト仕様の試験のうち、対象ID に受入条件を書いた物です。', ''];
  lines.push('## 要求から先へ', '');
  const header = ['要求', 'ID', '状態', '機能', '画面・帳票・処理', '外部 IF', '受入条件', 'テスト'];
  const rows = Object.values(model.definitions).filter(definition => definition.kind === 'REQ').sort((a, b) => compareIds(a.id, b.id)).map(definition => {
    const functions = unique(incoming(definition.id, ['FN']));
    const screens = unique(functions.flatMap(id => incoming(id, ['UI', 'RP', 'BT'])));
    const interfaces = unique(functions.flatMap(id => incoming(id, ['IF'])));
    const acceptance = unique(incoming(definition.id, ['AC'], '要求'));
    const tests = testsOf(acceptance);
    return [definition.name, definition.id, definition.status, linked(functions), linked(screens), linked(interfaces), join_(acceptance), tests.length ? tests.join('、') : '—'];
  });
  lines.push(mdTable(header, rows), '');
  lines.push('## 業務の決まりから受入条件へ', '');
  const ruleRows = Object.values(model.definitions).filter(definition => definition.kind === 'BR').sort((a, b) => compareIds(a.id, b.id)).map(definition => {
    const acceptance = unique(incoming(definition.id, ['AC'], '決まり'));
    const tests = testsOf(acceptance);
    return [definition.name, definition.id, join_(definition.references.filter(reference => kindOf(reference.id) === 'REQ').map(reference => reference.id)), join_(acceptance), tests.length ? tests.join('、') : '—'];
  });
  lines.push(mdTable(['業務の決まり', 'ID', '要求', '受入条件', 'テスト'], ruleRows), '');
  lines.push('## 機能から', '');
  const functionRows = Object.values(model.definitions).filter(definition => definition.kind === 'FN').sort((a, b) => compareIds(a.id, b.id)).map(definition => [
    definition.name, designLink(designPaths, definition.id), join_(unique(definition.references.filter(reference => kindOf(reference.id) === 'REQ').map(reference => reference.id))),
    linked(unique(incoming(definition.id, ['UI', 'RP', 'BT']))), linked(unique(incoming(definition.id, ['IF']))),
  ]);
  lines.push(mdTable(['機能', 'ID', '要求', '画面・帳票・処理', '外部 IF'], functionRows));
  return finish(lines.join('\n'));
}

// 設計一覧（md と HTML）。21 の機能・画面・帳票・処理・連携の行ごとの設計の文書と、要求ごとのテスト仕様。
const DESIGN_KIND_LABELS = Object.freeze({ FN: '機能', UI: '画面', RP: '帳票', BT: '処理', IF: '外部 IF' });
function designList(model, designs) {
  const index = designIndex(model, designs ?? {});
  const blocks = [{ h: 1, text: '設計一覧' }, { p: 'ID の一覧と結び付きの正本は要件の層（21-機能と画面と要求の文書の「機能」の欄）です。設計の文書は ID ごとに 1 本で、文書の無い ID は「—」です。道具が作る表示なので、手で直さずに作り直します。' }];
  for (const [kind, label] of Object.entries(DESIGN_KIND_LABELS)) {
    const rows = index.designs.filter(row => row.kind === kind).map(row => [row.name, row.id, join_(row.links), row.document ? { href: viewHref(row.document), text: row.title || row.document.split('/').pop() } : '—']);
    blocks.push({ h: 2, text: label }, { table: { header: [label, 'ID', kind === 'FN' ? '要求' : '機能', '設計の文書'], rows } });
  }
  // 要求の文（と題から付くファイル名）は書かない。board は答え待ちの間も設計一覧を出すので、回答用紙で伏せる要求の文を載せない。
  blocks.push({ h: 2, text: 'テスト仕様（要求ごと）' }, { table: { header: ['要求の ID', 'まとまり', 'テスト仕様', '試験の数'],
    rows: index.tests.map(row => [row.id, row.unit ?? '—', row.document ? { href: viewHref(row.document), text: `${row.id} のテスト仕様` } : '—', String(row.cases)]) } });
  return { md: blocksToMarkdown(blocks), html: blocksToHtml('設計一覧', blocks) };
}

// 前提の台帳の分類。AI の側（isAiAdded が真）は 移行・仮定・AI の提案・出どころが人の言葉と分からない の 4 つ、
// 人の言葉に AI が足した部分がある行（isAiAdded が偽で、出どころに AI か仮定を含む）は 5 つ目。
export const LEDGER_CATEGORIES = Object.freeze(['AI の提案', '仮定', '移行', '出どころが人の言葉と分からない', '人の言葉に AI が足した部分がある']);
function sourceCategory(source) {
  const text = textOf(source) ?? '';
  const outside = text.replace(/[（(][^（）()]*[）)]/g, ' ');
  if (!isAiAdded(text)) return '人の言葉に AI が足した部分がある';
  if (isMigrationSource(text)) return '移行';
  if (/仮定/.test(outside)) return '仮定';
  if (/AI/.test(text)) return 'AI の提案';
  return '出どころが人の言葉と分からない';
}
// 承認の止め（requirements-checks.mjs の approvalBlockers）が AI の側かを isAiAdded で見る種類（要求・業務の決まり・非機能・例）。
const WEIGHED_KINDS = Object.freeze(['REQ', 'BR', 'NF', 'EX']);
function assumptionLedger(model) {
  const lines = ['# 前提の台帳', '', 'AI が足したこと（要求・業務の決まり・非機能・例のうち、承認の止めと同じ判定で AI の側の行（出どころが AI の提案・仮定・移行の行と、人の言葉と分からない行）と、'
    + 'ほかの行で出どころが AI の提案か仮定の行と、人の言葉に AI が足した部分がある行）です。移行は、前の文書から AI が書き直した行です。印は、要求・業務の決まり・非機能は状態が合意か、例は人の答えがあるかです。', ''];
  const entries = [];
  for (const definition of Object.values(model.definitions)) {
    const source = definition.source ?? (definition.kind === 'EX' ? model.examples.find(row => row.id === definition.id)?.columns['出どころ'] : null);
    const aiSide = WEIGHED_KINDS.includes(definition.kind) && isAiAdded(source);
    if (!aiSide && (!textOf(source) || !/AI|仮定/.test(source))) continue;
    const example = definition.kind === 'EX' ? model.examples.find(row => row.id === definition.id) : null;
    const mark = example ? (example.answer.answered ? `確かめた（${example.answer.text}）` : '印なし') : definition.status === CONFIRMED ? '確かめた（合意）' : CLOSED_ROW.test(definition.status ?? '') ? `外した（${definition.status}）` : `印なし（${definition.status ?? '—'}）`;
    const weight = rowWeight(model, definition.id);
    entries.push({ category: sourceCategory(source), row: [example ? example.scene : definition.name, definition.id, weight.heavy ? '◆ 重い' : '軽い', join_(weight.reasons), mark, textOf(source) ?? '—', join_(linkedIssueIds(model, definition.id))] });
  }
  for (const category of LEDGER_CATEGORIES) {
    const rows = entries.filter(entry => entry.category === category).map(entry => entry.row).sort((a, b) => compareIds(a[1], b[1]));
    lines.push(`## ${category}（${rows.length} 件）`, '');
    lines.push(rows.length ? mdTable(['行', 'ID', '重さ', '重さの理由', '印', '出どころ', '未決'], rows) : '- 無し', '');
  }
  return finish(lines.join('\n'));
}

function checkReport(result, sheets) {
  const lines = ['# 点検の結果', '', `失敗 ${result.errors.length} 件、知らせ ${result.notices.length} 件。表示が正本と同じかの点検は、表示を作り直して比べる時にだけ行うので、ここには入れません。`
    + `回答の記録の画面からの取り込みの照合（answer-import-*・heavy-mark-not-from-screen・heavy-answer-not-from-screen）は、正本の組のフォルダーの ${ANSWER_IMPORT_RECORD_NAME} と照らし合わせた結果を入れます。`, ''];
  const table = entries => mdTable(['code', '文書', '行', 'ID', '中身'], entries.map(entry => [entry.code, entry.document, entry.line === null ? '—' : String(entry.line), entry.id, entry.detail]));
  lines.push('## 失敗', '', result.errors.length ? table(result.errors) : '- 無し', '');
  lines.push('## 知らせ', '', result.notices.length ? table(result.notices) : '- 無し', '');
  lines.push('## 回答の画面の量', '', `上限は 1 枚 重い問い ${ANSWER_SHEET_LIMITS.questions} 件（軽い問いと印は数えない）・目安 ${ANSWER_SHEET_LIMITS.minutes} 分です。目安の分 = 字数 ÷ ${ANSWER_SHEET_LIMITS.charsPerMinute} ＋（問い ＋ 絵の問）× ${ANSWER_SHEET_LIMITS.minutesPerQuestion} ＋ 絵の枚数 × ${ANSWER_SHEET_LIMITS.minutesPerFigure}。`, '');
  lines.push(sheets.length ? mdTable(['回答の画面', '字数', '問い', '絵', '目安の分', '次に聞く'], sheets.map(sheet => [sheet.page, String(sheet.characters), String(sheet.questions.length), String(sheet.figures), String(sheet.minutes), String(sheet.next.length)])) : '- 無し');
  return finish(lines.join('\n'));
}

function scopeExtract(model, unit, files) {
  const scope = extractRequirementScope(model, unit.definitions);
  const source = unit.path ? files.find(file => file.path === unit.path) : null;
  // まとまりに結ぶ要求の文書（unit.documents）は共有の正本に数えず、まとまりの文書と同じく全文を写す。
  const unitPaths = new Set(model.units.flatMap(entry => [entry.path, ...(entry.documents ?? [])]).filter(Boolean));
  const shared = new Set(model.documents.filter(document => !unitPaths.has(document.path) && document.unit === null && !SHARED_EXCLUDED_PARTS.includes(document.part)).map(document => document.path));
  const lines = [`# 取り出し — ${unit.name}`, '', `変更の時に読む範囲です。まとまりの文書の全文と、共有の正本のうち、このまとまりの ID から関係を ${SCOPE_DEPTH} 段までたどった行だけを写します。`, '',
    `- たどった ID: ${scope.ids.length} 件`, ''];
  lines.push(`## まとまりの文書（${unit.path ?? '—'}）`, '');
  if (source) lines.push('````markdown', source.text.replaceAll('\r\n', '\n').replace(/\n+$/, ''), '````', '');
  else lines.push('- まとまりの文書がありません', '');
  for (const path of unit.documents ?? []) {
    const linked = files.find(file => file.path === path);
    if (!linked) continue;
    lines.push(`## 要求の文書（${path}）`, '', '````markdown', linked.text.replaceAll('\r\n', '\n').replace(/\n+$/, ''), '````', '');
  }
  lines.push('## 共有の正本の行', '');
  const rows = scope.rows.filter(row => shared.has(row.document));
  if (!rows.length) lines.push('- 無し');
  let current = null;
  for (const row of rows) {
    const key = `${row.document}\u0000${row.section.h2 ?? ''}\u0000${row.section.h3 ?? ''}\u0000${row.header.join('|')}`;
    if (key !== current) {
      if (current !== null) lines.push('');
      current = key;
      lines.push(`### ${row.document} — ${[row.section.h2, row.section.h3].filter(Boolean).join(' / ') || '（見出し無し）'}`, '', `| ${row.header.map(cell).join(' | ')} |`, `|${row.header.map(() => '---').join('|')}|`);
    }
    lines.push(`| ${row.cells.map(cell).join(' | ')} |`);
  }
  return finish(lines.join('\n'));
}

// ---- どの画面にも出ない、承認を止める物 ----

/**
 * 承認を止める物（まとまりごとの承認の止めの stopping・heavyWithoutScreen・unmarkedHeavy・laterUnconfirmed）のうち、どの人の回答の画面にも
 * 出ていない物（今回の問い・次に聞くこと・印の行・答えの後に出す行・準備中で止めた問いのどれにも無い）。ほかの点検が同じ行を失敗にする物
 * （合意にした印の無い重い行・閉じた重い問い・答える人が表に無い問い）と、準備中のまとまりの行は数えない。
 * 今の決まりでは、割り当ての無い行は依頼した人の画面に出て、答える人が表に無い行は unknown-answerer が先に失敗にするので、
 * ここで見つかるのは、出す相手の決まりが崩れた時（道具の誤りを含む）。承認を止める物が人に見えないまま残るのを、点検で必ず見つける。
 * @param {object} model  parseRequirementSet の結果
 * @param {{ entry: object, data: object }[]} pages  答える人ごとの、作った記録の 1 件と回答の画面のデータ
 * @param {object[]} approvalSummary  まとまりごとの承認を止める物の ID
 * @returns {{ code: string, document: string|null, line: number|null, id: string, detail: string }[]}
 */
export function unseenStops(model, pages, approvalSummary, holds = NO_HOLDS, waiting = new Set()) {
  if (holds.all) return [];
  const shown = new Set(pages.flatMap(({ entry, data }) => [...entry.questions, ...entry.next, ...(entry.held?.ids ?? []), ...entry.hidden,
    ...data.qs.flatMap(question => question.alsoIds ?? []), ...data.ai.map(row => row.id)]));
  // 後で決めると確かめ済みの問い（「次に聞くこと」に題だけが出る物）は、もう聞かないので、値の空の行が待つ相手に数えない。
  // まだ後で決めると確かめていない問い（承認を止めている物）は、数の上限で次の回に回っても、次に聞く。
  const unconfirmed = new Set(approvalSummary.flatMap(unit => unit.laterUnconfirmed));
  const asking = id => shown.has(id) && (!isDeferredHeavyIssue(model, issueOf(model, id)) || unconfirmed.has(id) || pages.some(({ entry, data }) => entry.questions.includes(id) || data.ai.some(row => row.id === id)));
  const names = new Set(model.answerers.map(answerer => answerer.name));
  const ids = uniqueSorted(approvalSummary.flatMap(unit => [...unit.stopping, ...unit.heavyWithoutScreen, ...unit.unmarkedHeavy, ...unit.laterUnconfirmed, ...(unit.waitingMarks ?? [])]), compareIds);
  const errors = [];
  const fail = (row, detail) => errors.push({ code: UNSEEN_STOP_ERROR_CODE, document: row.document ?? null, line: row.line ?? null, id: row.id, detail });
  for (const id of ids) {
    if (shown.has(id)) continue;
    const question = issueOf(model, id) ?? model.examples.find(example => example.id === id) ?? null;
    if (question) {
      const issue = kindOf(id) === 'ISS';
      // 聞いてよいかの答えを待っている人への問いは、行き詰まりでなく待ち（その人の画面は、答えの後に作る）。
      if (waiting.has(question.answerer?.name)) continue;
      if ((issue && !isOpenIssue(question)) || !names.has(question.answerer?.name) || heldBy(holds, issue ? issueUnits(model, id) : unitsOf(model, id))) continue;
      fail(question, `承認を止める問い ${id} が、どの人の回答の画面にも出ていない（答える人: ${question.answerer.name}）。表示を作り直しても出ない時は、この問いの答える人を、答える人の表に居る人に直す`);
      continue;
    }
    const definition = model.definitions[id];
    if (!definition || definition.status === CONFIRMED || heldBy(holds, unitsOf(model, id))) continue;
    // 中身の無い重い行は、中身を決める開いた未決の問いが画面に出ていればよい。
    const hollow = isHollowHeavyRow(model, definition);
    if (hollow && linkedIssueIds(model, id).some(asking)) continue;
    if (hollow && linkedIssueIds(model, id).some(issueId => shown.has(issueId))) {
      fail(definition, `承認を止める行 ${id}（${definition.name}）は値が空で、待っている問い（${linkedIssueIds(model, id).join('、')}）は、この観点の問いでないか、後で決めると答え済みなので、どの人の画面でも聞かない。この観点の問い（題の頭が「${intakeAspectTitlePrefix(textOf(definition.columns?.['観点']))}」）を未決に立てて、この行の未決の列に書く`);
      continue;
    }
    const named = definition.kind === 'NF' ? parseRespondent(definition.columns?.['答える人'] ?? '').name : null;
    if (named !== null && waiting.has(named)) continue;
    const reason = !names.size ? '答える人の表に人が居ない。目的と範囲の文書の答える人の表に、依頼した人を足す'
      : named !== null && !names.has(named) ? `この行の答える人「${named}」が答える人の表に無い。目的と範囲の文書の答える人の表に ${named} を足すか、この行の答える人を表に居る人に直す`
        : 'この行の答える人の列か、行が属するまとまりを「主に読むまとまり」に持つ人を、答える人の表に書く';
    fail(definition, `承認を止める行 ${id}（${definition.name}）が、どの人の回答の画面にも出ていない。${reason}`);
  }
  return errors;
}

/**
 * 承認を止める物のうち、どの人の回答の画面にも出ていない物の一覧（点検の失敗と同じ物。純粋な関数）。
 * @param {{ path: string, text: string }[]} files
 * @param {{ tier?: 2|3, answerImportRecord?: string|null }} [options]
 */
export function unseenStoppingRows(files, options = {}) {
  return buildViews(files, options).unseen.map(entry => ({ ...entry }));
}

// ---- 全体 ----

const sortViews = map => new Map([...map.entries()].sort((a, b) => compareCodePoints(a[0], b[0])));

function buildViews(files, { tier, testRefs = null, transform, answerImportRecord = null, designs = null, briefAmendStops = [] } = {}) {
  if (!Array.isArray(files)) throw new TypeError('renderRequirementViews には [{ path, text }] の配列を渡します。');
  const sources = files.map(file => ({ path: String(file.path).replaceAll('\\', '/'), text: String(file.text) })).sort((a, b) => compareCodePoints(a.path, b.path));
  const model = parseRequirementSet(sources);
  const result = checkRequirements({ files: sources, model, tier, answerImportRecord });
  // ID ごとの設計の文書と要求ごとのテスト仕様（readDesignSources の結果）。組をまたぐ点検の失敗を点検の結果に足し、
  // 追跡表のテストの列は（testRefs を渡さなければ）テスト仕様の試験の行の受入 ID から作る（views と check が同じ関数で読む）。
  const designSet = { designs: designs?.designs ?? [], testSpecs: designs?.testSpecs ?? [] };
  if (designs) result.errors.push(...designSetErrors({ model, ...designSet }));
  const traceRefs = testRefs ?? testRefsFromSpecs(designSet.testSpecs);
  // 取り込みの照合は、正本と取り込みの記録だけから決まる（表示を読まないので、表示の一致の点検と循環しない）。
  const imports = checkAnswerImports({ files: sources, model, recordText: answerImportRecord });
  const importErrors = imports.errors;
  const screenAnswers = screenAnswerCounts(model, sources, answerImportRecord, imports.verified);
  const figures = renderRequirementFigures(model, transform ? { transform } : {});
  const views = new Map();
  for (const figure of figures) views.set(`図/${figure.name}`, finish(figure.svg));
  const usedNames = new Set();
  const nameFor = base => { let name = safeFileBase(base); for (let index = 2; usedNames.has(name.toLowerCase()); index += 1) name = `${safeFileBase(base)}-${index}`; usedNames.add(name.toLowerCase()); return name; };
  const sheets = [];
  // 答える人のだれかにまだ伏せている文（まだ承認できない間の、承認の 1 枚の絵のセルの替えに使う）。
  // redraw は、図に写す文を替える関数（redact）を渡して絵を描き直す口（表示/図/ に書く絵 figures には redact を渡さない）。
  const redraw = (redact, redactWhole) => renderRequirementFigures(model, { ...(transform ? { transform } : {}), redact, redactWhole });
  const hiddenTexts = [];
  // 答える人ごとの回答の画面のデータ（board の回答の頁と取り込みの照合が使う。作った記録には入れない）。
  const pages = [];
  const bodies = requirementDocumentBodies(model, sources);
  // 回答の画面の止め（AI が埋める物が残るまとまりの問いを出さない。承認の止めと同じ unitFillGaps の割り当て）。
  const holds = answerScreenHolds(model);
  // 割り当ての無い、AI が足した重い行（承認を止める行）は、依頼した人の画面に出す（どの画面にも出ない止める行を作らない）。
  const requester = requesterOf(model);
  const fallbackIds = new Set(aiRows(model, imports.verified).filter(definition => rowWeight(model, definition.id).heavy && !rowAssignees(model, definition).length && rowAudience(model, definition).length).map(definition => definition.id));
  // 依頼した人が「聞いてよい」と答えるまで、その人の回答の画面（HTML・md）は作らない（前に作った物は、表示の片付けで消える）。
  const waiting = new Set(waitingAnswerers(model, imports.verified));
  for (const answerer of model.answerers) {
    if (waiting.has(answerer.name)) continue;
    const name = nameFor(answerer.name);
    const state = {};
    const sheet = buildAnswerSheet(model, answerer, figures, state, imports.verified, bodies, holds, redraw, answerer === requester ? fallbackIds : new Set());
    hiddenTexts.push(...(state.hiddenTexts ?? []));
    const version = sheetVersion(sheet);
    const sheetPath = `回答用紙-${name}.md`, pagePath = `回答-${name}.html`;
    const parts = answerPageParts(answerer, sheet, version, model);
    views.set(sheetPath, sheet.text);
    // 準備中の画面は動く部品を持たない静かな頁（問い・書き出し・取り込みの口を出さない）。
    views.set(pagePath, sheet.preparing
      ? blocksToHtml(`回答 — ${answerer.name}（準備中）`, [{ h: 1, text: `回答 — ${answerer.name}（準備中）` }, ...sheet.head.slice(1).map(line => ({ p: line }))])
      : answerPage(parts));
    const entry = {
      answerer: answerer.name, sheet: sheetPath, page: pagePath, version, characters: sheet.chars, minutes: round1(sheet.minutes), figures: sheet.figures.length,
      questions: sheet.asked.map(item => item.id), next: sheet.deferred.map(item => item.id), relabels: state.relabels, hidden: state.hidden, nextStopping: state.nextStopping,
      // 止めた問いの数と理由（止めた時だけ。理由は点検の code → 件数）。
      ...(sheet.held ? { held: { ...sheet.held, ids: [...sheet.held.ids], reasons: { ...sheet.held.reasons }, units: [...sheet.held.units] } } : {}),
    };
    sheets.push(entry);
    pages.push({ entry, data: parts.data, figures: parts.figures, redactions: parts.redactions });
  }
  const approvals = [], extracts = [], approvalIndex = [];
  // 承認の 1 枚で伏せるのは、回答用紙で伏せた行（答える人ごとの用紙の hidden の和）だけ（承認の 1 枚の伏せ）。
  const hiddenIds = new Set(sheets.flatMap(sheet => sheet.hidden));
  // まとまりごとの承認を止める物の ID（requirements check --json に出す。内部の値は出さない）。
  const approvalSummary = [];
  // 承認の 1 枚の絵で替えたセル（測る時と試験が読む。表示・作った記録には入れない）。
  const approvalRedactions = [];
  // 収束の知らせ（答える人の食い違い・止めるにした軽い未決）。点検の結果と requirements check に出す。
  result.notices.push(...convergenceNotices(model, imports.verified));
  for (const answerer of model.answerers) if (waiting.has(answerer.name)) result.notices.push({ code: NEW_ANSWERER_WAIT_NOTICE_CODE, document: null, line: answerer.line ?? null, id: null, detail: waitingAnswererLine(model, answerer.name) });
  // 中身が 0 件の要件（目標・要求・受入条件）と、機能とデータの対応の列の誤りの知らせ（失敗にしない。新しい承認は断る）。
  result.notices.push(...scopeGapNotices(model));
  const unitNames = new Set();
  for (const unit of model.units) {
    let base = safeFileBase(unit.name);
    for (let index = 2; unitNames.has(base.toLowerCase()); index += 1) base = `${safeFileBase(unit.name)}-${index}`;
    unitNames.add(base.toLowerCase());
    const counted = screenAnswers.get(unit.name) ?? { board: 0, file: 0 };
    // 承認も止める点検の失敗は、取り込みの照合の側と、正本の組の点検の側（答えの反映の漏れ・AI の提案だけの合意）の両方から集める。
    const { blocks, canApprove, figureRedactions, redrawn } = approvalBlocks(model, unit, figures, sources, counted, { verified: imports.verified, importErrors: [...importErrors, ...result.errors], hiddenIds, hiddenTexts, redraw, base, briefAmendStops });
    // まだ承認できない間の、セルの文を替えた絵（md が指す。承認できるようになるか、替える所が無くなれば、作り直しで消える）。
    for (const entry of redrawn) views.set(`図/${entry.file}`, finish(entry.svg));
    const blockers = approvalBlockers({ model, verified: imports.verified, unit: unit.name });
    const idsOf = list => list.map(row => row.id);
    approvalSummary.push({
      unit: unit.name, canApprove, stopping: idsOf(blockers.stopping), unreadable: idsOf(blockers.unreadable), heavyWithoutScreen: idsOf(blockers.heavyWithoutScreen),
      unmarkedHeavy: idsOf(blockers.unmarkedHeavy), laterUnconfirmed: idsOf(blockers.laterUnconfirmed), ...(blockers.waitingMarks.length ? { waitingMarks: idsOf(blockers.waitingMarks) } : {}),
      importIntegrity: [...new Set(importErrors.filter(error => IMPORT_INTEGRITY_CODES.includes(error.code)).map(error => error.code))],
      lightUnconfirmed: [...blockers.lightUnconfirmed], lightStopping: [...blockers.lightStopping],
      screenTransitionsMissing: idsOf(blockers.screenTransitionsMissing),
      emptyScope: blockers.emptyScope.map(gap => gap.code),
    });
    approvalRedactions.push({ unit: unit.name, canApprove, redactions: figureRedactions });
    views.set(`承認の1枚-${base}.md`, blocksToMarkdown(blocks));
    views.set(`承認の1枚-${base}.html`, blocksToHtml(`承認の 1 枚 — ${unit.name}`, blocks));
    views.set(`取り出し-${base}.md`, scopeExtract(model, unit, sources));
    approvals.push(`承認の1枚-${base}.md`);
    extracts.push(`取り出し-${base}.md`);
    approvalIndex.push({ unit: unit.name, md: `承認の1枚-${base}.md`, html: `承認の1枚-${base}.html`, canApprove, screenAnswers: { board: counted.board, file: counted.file }, screenPeople: screenPeopleOf(counted) });
  }
  // 承認を止める物のうち、どの人の回答の画面にも出ていない物（点検の失敗）。
  const unseen = unseenStops(model, pages, approvalSummary, holds, waiting);
  result.errors.push(...unseen);
  const list = requirementList(model);
  views.set('要求一覧.md', list.md);
  views.set('要求一覧.html', list.html);
  views.set('追跡表.md', traceTable(model, traceRefs, designSet));
  const designViews = designList(model, designSet);
  views.set('設計一覧.md', designViews.md);
  views.set('設計一覧.html', designViews.html);
  views.set('前提の台帳.md', assumptionLedger(model));
  views.set('点検の結果.md', checkReport({ errors: [...result.errors, ...importErrors], notices: result.notices }, sheets));
  const record = {
    schemaVersion: RECORD_SCHEMA_VERSION,
    answerSheets: sheets,
    approvalSheets: approvals,
    extracts,
    figures: figures.map(figure => figure.name),
  };
  views.set(VIEW_RECORD_NAME, finish(JSON.stringify(record, null, 2)));
  return { views: sortViews(views), model, result, sheets, importErrors, pages, approvalIndex, approvalSummary, holds, figures, approvalRedactions, unseen };
}

/**
 * 回答の画面の止めの知らせ（requirements views --write の stderr に出す行。止めた問いが無ければ空の配列）。
 * @param {object[]} sheets  作った記録の answerSheets
 * @param {2|3|null} tier
 * @param {{ unowned?: object|null }} [options]  unowned は出どころの分からない組（骨子の合意の前。その間は、雛形を埋める手と「回答の画面はまだ渡さない」を出さない）
 * @returns {string[]}
 */
export function answerHoldNotice(sheets, tier, { unowned = null } = {}) {
  const held = sheets.filter(sheet => sheet.held);
  if (!held.length) return [];
  const codes = [...new Set(held.flatMap(sheet => Object.keys(sheet.held.reasons)))];
  return [
    `回答の画面の止め: AI が埋める物が残るまとまりの問いを出していません（${held.map(sheet => `${sheet.answerer} ${sheet.held.questions} 件${sheet.held.preparing ? '・準備中' : ''}`).join('、')}）。`,
    ...requirementsNextSteps(codes, tier, { unowned }),
  ];
}

// ---- 図の場所の案内（requirements views --write の出力の tell と next） ----

const FIGURE_KIND_LABELS = Object.freeze({ 'business-flow': '今とこれから', state: '状態の移り変わり', 'screen-flow': '画面の移り変わり', screen: '画面の絵' });
/** 作った図の種類を並べた文（同じ種類が 2 枚以上なら枚数を添える）。 */
export const figureKindsText = guide => Object.entries(FIGURE_KIND_LABELS).map(([kind, label]) => [label, guide.figures.filter(figure => figure.kind === kind).length]).filter(([, count]) => count > 0)
  .map(([label, count]) => (count > 1 ? `${label} ${count} 枚` : label)).join('・');
/**
 * 画面の行があるのに、画面の移り変わりの行が無いか（元か先の片方が空欄の印の行は数えない。数が渡らない時は、図の有無で見る）。
 * この間は、回答の画面を人に渡す文を出さない（先に表を書かせる）。
 * @param {{ figures: { kind: string }[], screens: number, transitions?: number }} guide
 */
export const screenFlowMissing = guide => guide.screens > 0 && (typeof guide.transitions === 'number' ? guide.transitions === 0 : !guide.figures.some(figure => figure.kind === 'screen-flow'));
/**
 * 人に伝える図の場所の文（tell）と AI への決まり（next）を作る（純粋な関数。文はここ 1 か所で、手順の文書には持たない）。
 * tell は、図が 1 枚以上あり、回答の画面の止め（準備中のまとまり）が無い時だけ作る。指す先は、聞く事が残っている回答の画面
 * （「図で全体を見る」の節）。聞く事が残っている回答の画面が無い時は、承認の 1 枚（「絵」の節）。
 * 画面の行があるのに画面の移り変わりの行が無い間は、tell を作らず、next に表を書く手だけを出す（先に表を書かせる。図の無い画面の場所を人に伝えない）。
 * @param {{ figures: { kind: string }[], answerPages: { answerer: string, page: string, asks: boolean, open?: boolean, preparing: boolean }[],
 *   approvals: { unit: string, html: string }[], held: object[], screens: number, transitions?: number, tier?: 2|3|null }} guide  writeRequirementViews の返り値の guide
 * @param {(path: string) => string} absolute  表示/ からの相対パスを、人がそのまま開ける絶対パスにする関数
 * @param {{ screenTold?: boolean }} [options]  screenTold: 回答の画面を渡す文（answerScreenMessages の tell）をこの前に出す時は true。
 *   前の文が場所を言うのは答える物が残る頁（open）だけなので、図の案内が指す頁の全部が open の時だけ場所を省く。「tell の文を添える」の決まりは 2 度言わない。
 * @returns {{ tell?: string, next?: string }}
 */
export function figureGuideMessages(guide, absolute, { screenTold = false } = {}) {
  const out = {};
  const next = [];
  const flowMissing = screenFlowMissing(guide);
  // 片方が空欄の行だけの組は、図（箱の無い 1 枚）はあるので、「図がありません」でなく「行がありません」と言う。
  const hasFlowFigure = guide.figures.some(figure => figure.kind === 'screen-flow');
  if (flowMissing) next.push(`画面の行が ${guide.screens} 件あるのに、${hasFlowFigure ? '画面の移り変わりの表に、元の画面と行き先の画面の両方が決まった行がありません' : '画面の移り変わりの図がありません'}。回答の画面を渡す前に、${withTierText(SCREEN_TRANSITIONS_STEP, guide.tier)}。`);
  if (guide.figures.length && !guide.held.length && !flowMissing) {
    const pages = guide.answerPages.filter(page => page.asks && !page.preparing);
    const places = pages.length
      ? pages.map(page => (pages.length > 1 ? `${page.answerer}: ` : '') + absolute(page.page))
      : guide.approvals.map(sheet => (guide.approvals.length > 1 ? `${sheet.unit}: ` : '') + absolute(sheet.html));
    if (places.length) {
      const told = screenTold && pages.length > 0 && pages.every(page => page.open === true);
      const where = pages.length ? '回答の画面の「図で全体を見る」で見られます' : '次のファイルをブラウザーで開くと、「絵」の所で見られます';
      const made = `図を ${guide.figures.length} 枚作りました（${figureKindsText(guide)}）。`;
      out.tell = [
        told ? `${made}同じ画面の「図で全体を見る」で見られます。` : `${made}${where}: ${places.length === 1 ? places[0] : ''}`.replace(/ $/, ''),
        ...(places.length > 1 && !told ? places.map(place => `- ${place}`) : []),
        '図は、AI の案を道具が絵にした物です。理解のための物で、見ても承認にはなりません（答えなくて構いません）。',
        `違う所や、足りない${guide.screens > 0 ? '画面・操作' : '所'}は、回答の画面の補足の欄か、この会話で伝えてください。`,
      ].join('\n');
      next.push(screenTold ? '図の中身を会話に写さない。' : '回答の画面を人に渡す時に、tell の文を添える（文を変えない。図の中身を会話に写さない）。');
    }
  }
  for (const line of guide.waiting ?? []) next.push(`${line}（この人の回答の画面を、手で作らない・渡さない）。`);
  if (next.length) out.next = next.join(' ');
  return out;
}
const withTierText = (text, tier) => (tier === 2 || tier === 3 ? text.replaceAll('2|3', String(tier)) : text);

// ---- board の回答の頁と一覧の口（board のサーバーが使う。どれも純粋な関数で、files と options は renderRequirementViews と同じ） ----

const pageOf = (built, person) => built.pages.find(page => page.entry.answerer === person) ?? null;

/**
 * 答える人 1 人の回答の画面のデータ（file の控えの画面に埋める物と同じ。見立ての ai・rec を含む）と、作った記録の 1 件。
 * 取り込みの照合（requirements-import.mjs）が使う。見立てを含むので、board の頁にはそのまま出さない（renderAnswerPageData を使う）。
 * @param {{ path: string, text: string }[]} files
 * @param {{ tier?: 2|3, person: string, transform?: Function, answerImportRecord?: string|null }} options
 * @returns {{ sheet: object, data: object }|null}  sheet は 作った記録.json の answerSheets の 1 件（relabels・version など）。答える人が居なければ null
 */
export function answerPageData(files, { person, ...options } = {}) {
  const page = pageOf(buildViews(files, options), person);
  return page ? { sheet: page.entry, data: page.data } : null;
}

/**
 * board の回答の頁に出すデータ（見立てを除いた画面のデータ）と、問いの ID → 見立て の表。
 * data は回答の画面のデータから、問いの ai（重い問いの AI の見立て）と rec（軽い問いのおすすめ）を除き、hasAi・hasRec（真偽）を置いた物。
 * reveals は board が最初の答えを受けた後に返す見立て（{ ai: { label, text }|null, rec: string|null }）。頁に埋めない。
 * data.ai の伏せた行は文（rowText）を除き、after（どの問いの答えの後に出すか）だけを残す。hiddenRows は伏せた行の
 * { id, after, text }（文は after の問いの最初の答えをすべて受けた後に board が返す。頁に埋めない）。
 * figures は絵のファイルの名前（表示/図/ の名前。data.figs、data.refs の順）、svgs は名前 → SVG の文字（表示/図/ と同じバイト。
 * セルの文を替えた参考の図だけは、替えた後の SVG）。
 * @param {{ path: string, text: string }[]} files
 * @param {{ tier?: 2|3, person: string, transform?: Function, answerImportRecord?: string|null }} options
 * @returns {{ person: string, version: string, sheet: string, page: string, data: object, reveals: Record<string, { ai: object|null, rec: string|null }>, hiddenRows: { id: string, after: string[], text: string }[], figures: string[], svgs: Record<string, string> }|null}
 */
export function renderAnswerPageData(files, { person, ...options } = {}) {
  const built = buildViews(files, options);
  const page = pageOf(built, person);
  if (!page) return null;
  const qs = page.data.qs.map(({ ai, rec, ...rest }) => ({ ...rest, hasAi: ai !== null && ai !== undefined, hasRec: typeof rec === 'string' && rec !== '' }));
  const reveals = Object.fromEntries(page.data.qs.map(question => [question.id, { ai: question.ai ?? null, rec: question.rec ?? null }]));
  // 伏せた行の文（rowText）も頁に埋めない。board が after の問いの最初の答えをすべて受けた後に、見立てと一緒に返す。
  const ai = page.data.ai.map(({ rowText, ...rest }) => rest);
  const hiddenRows = page.data.ai.filter(row => row.hidden && Array.isArray(row.after) && typeof row.rowText === 'string').map(row => ({ id: row.id, after: [...row.after], text: row.rowText }));
  // 絵の名前の一覧は、絵（figs）の後ろに参考の図（refs）。セルの文を替えた参考の図は、替えた後の SVG を返す（表示/図/ のファイルは替える前）。
  const figures = page.figures.map(figure => figure.name);
  const redrawn = new Map(page.figures.filter(figure => typeof figure.raw === 'string').map(figure => [figure.name, figure.raw]));
  return {
    person: page.entry.answerer, version: page.entry.version, sheet: page.data.sheet, page: page.entry.page,
    data: { ...page.data, qs, ai }, reveals, hiddenRows, figures, svgs: Object.fromEntries(figures.map(name => [name, redrawn.get(name) ?? built.views.get(`図/${name}`)])),
  };
}

/**
 * 図の中で「（答えの後に出ます）」に替えたセルの一覧（替えすぎを人が読むための口。表示には書かない）。
 * pages は答える人ごとの「図で全体を見る」の図、approvals はまとまりごとの承認の 1 枚の絵。cell は替えた元の文、hidden は当たった伏せた文。
 * @returns {{ pages: { person: string, figures: number, references: number, redactions: { figure: string, cell: string, hidden: string }[] }[],
 *   approvals: { unit: string, canApprove: boolean, redactions: { figure: string, cell: string, hidden: string }[] }[] }}
 */
export function figureRedactionReport(files, options = {}) {
  const built = buildViews(files, options);
  return {
    pages: built.pages.map(({ entry, data, redactions }) => ({ person: entry.answerer, figures: data.figs.length, references: data.refs.length, redactions })),
    approvals: built.approvalRedactions,
  };
}

/**
 * 答える人の一覧（board の回答の頁の一覧に使う）。並びは正本の答える人の表の順。
 * hidden は回答用紙で「答えの後に書きます」と伏せた行の数（この人が答える重い問いの答えで中身が決まる行）。
 * board はどれかの人の hidden が 1 以上の間、AI の案が読める表示（前提の台帳・追跡表・要求一覧）を書類の一覧に出さない。
 * preparing は回答の画面の止めで準備中の頁になった人か（AI が雛形を埋めて作り直すまで答えられない）。
 * @returns {{ person: string, sheet: string, page: string, version: string, questions: number, heavyQuestions: number, figures: number, hidden: number, preparing: boolean }[]}
 */
export function listAnswerPages(files, options = {}) {
  return buildViews(files, options).pages.map(({ entry, data }) => ({
    person: entry.answerer, sheet: entry.sheet, page: entry.page, version: entry.version, questions: data.qs.length, heavyQuestions: data.qs.filter(question => question.heavy).length, figures: data.figs.length,
    hidden: entry.hidden.length,
    // 準備中（AI が埋める物が残り、この人の問いを全部止めた）。board の一覧が「準備中」と出す。
    preparing: entry.held?.preparing === true,
  }));
}

/**
 * 承認の 1 枚の一覧（まとまりごと）。md・html は 表示/ からの相対パス。canApprove は承認の 1 枚の「承認できるか」と同じ判定。
 * screenAnswers は照合の通った取り込みの答えの数（board の受領あり・控えの道）。answerImportRecord を渡さなければ 0。
 * @returns {{ unit: string, md: string, html: string, canApprove: boolean, screenAnswers: { board: number, file: number } }[]}
 */
export function listApprovalSheets(files, options = {}) {
  return buildViews(files, options).approvalIndex.map(entry => ({ ...entry, screenAnswers: { ...entry.screenAnswers }, screenPeople: { ...entry.screenPeople } }));
}

/**
 * 正本の組から表示を作る（純粋な関数）。
 * @param {{ path: string, text: string }[]} files  正本の組のフォルダーからの相対パスと中身（表示/ は渡さない）。
 * @param {{ tier?: 2|3, testRefs?: Record<string, string[]>|null, transform?: Function }} [options]
 *   tier は点検の段（点検の結果に使う）。testRefs は受入条件 ID → テストの名前（無ければ追跡表のテストの列は —）。
 *   transform は renderRequirementFigures にそのまま渡す（絵に手を加える経路。安全の検査はその後に当たる）。
 *   answerImportRecord は取り込みの記録（取り込みの記録.json）の中身（無ければ null）。点検の結果の取り込みの照合に使う。
 *   フォルダーから表示を書く・比べる・点検する関数は、フォルダーの取り込みの記録を読んで渡す。
 * @returns {Map<string, string>}  表示/ からの相対パス（/ 区切り）→ 中身。キーは符号位置の順。
 */
export function renderRequirementViews(files, options = {}) {
  return buildViews(files, options).views;
}

// 表示/ の下のファイルを、表示/ からの相対パスで集める（リンクは辿らず、ファイルとして数える）。
async function listViewFiles(viewDir) {
  const found = [];
  const walk = async relative => {
    let entries;
    try { entries = await readdir(relative ? join(viewDir, relative) : viewDir, { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory() && !entry.isSymbolicLink()) await walk(path);
      else found.push(path);
    }
  };
  await walk('');
  return found.sort(compareCodePoints);
}
async function assertViewDirectory(viewDir) {
  try { if ((await lstat(viewDir)).isSymbolicLink()) throw new Error(`${viewDir} はリンクです。表示のフォルダーはリンクにしません。`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

/**
 * 正本の組のフォルダーを読み、表示/ の下に表示を書く。作る物に無いファイルは 表示/ の下から消す。表示/ の外は触らない
 * （表示/ の下のリンクは、リンクだけを外してから書く。リンクの先には書かない。ハードリンクも、一時ファイルからの置き換えで切る）。
 * @param {string} dir  正本の組のフォルダー（例: <案件>/docs/product/requirements）。
 * held は回答の画面の止めで問いを止めた答える人の作った記録の answerSheets（止めが無ければ空）。
 * guide は図の場所の案内の材料（figureGuideMessages に渡す。図の種類・回答の画面・承認の 1 枚・画面の行の数）。
 * @returns {Promise<{ written: string[], removed: string[], held: object[], guide: object }>}
 */
export async function writeRequirementViews(dir, options = {}) {
  const built = buildViews(await readRequirementSources(dir), { ...options, answerImportRecord: await readAnswerImportRecordText(dir), designs: await readSetDesigns(dir), briefAmendStops: await readBriefAmendStops(dir) });
  const { views } = built;
  const held = built.sheets.filter(sheet => sheet.held);
  const viewDir = join(dir, VIEW_DIRECTORY_NAME);
  await assertViewDirectory(viewDir);
  const removed = [];
  for (const path of await listViewFiles(viewDir)) {
    if (views.has(path)) continue;
    const full = join(viewDir, path);
    // リンクはリンクだけを外す（先の実体は消さない）。
    const stats = await lstat(full).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stats?.isSymbolicLink()) await unlink(full);
    else await rm(full, { force: true });
    removed.push(path);
  }
  const written = [];
  for (const [path, text] of views) {
    const target = join(viewDir, path);
    await unlinkLinksOnPath(viewDir, path);
    await mkdir(dirname(target), { recursive: true });
    // 同じフォルダーの一時ファイルに書いてから置き換える（ハードリンクは切れ、表示/ の外の実体は変わらない）。失敗したら一時ファイルを消す。
    await atomicWrite(target, text);
    written.push(path);
  }
  const guide = {
    figures: built.figures.map(figure => ({ name: figure.name, kind: figure.kind, title: figure.title })),
    // asks: 聞く事が残っている回答の画面か（問い・印を付ける行・絵のどれかがある）。
    // open: 人が答える物が残っているか（問いか、印を付けられる行。絵だけの頁は入らない。回答の画面を渡す文を出すかを決める）。
    answerPages: built.pages.map(({ entry, data }) => ({ answerer: entry.answerer, page: entry.page, preparing: entry.held?.preparing === true,
      asks: data.qs.length > 0 || data.ai.length > 0 || data.figs.length > 0,
      open: data.qs.length > 0 || data.ai.some(row => row.markable) })),
    approvals: built.approvalIndex.map(entry => ({ unit: entry.unit, html: entry.html, canApprove: entry.canApprove, path: built.model.units.find(unit => unit.name === entry.unit)?.path ?? null })),
    held, screens: screenFlowState(built.model).screens.length, transitions: screenFlowState(built.model).transitions, tier: options.tier ?? null,
    // 聞いてよいかの答えを待っていて、回答の画面を作らなかった人の知らせ（AI が、作り忘れと見て手で作らないように出す）。
    waiting: built.result.notices.filter(notice => notice.code === NEW_ANSWERER_WAIT_NOTICE_CODE).map(notice => notice.detail),
  };
  return { written, removed, held, guide };
}

// 表示/ の下の、書く先までのフォルダーとファイルのうちリンク（シンボリックリンク・ジャンクション）を外す。
// リンクの先（表示/ の外かもしれない実体）には書かない。
async function unlinkLinksOnPath(viewDir, path) {
  const parts = path.split('/');
  for (let index = 1; index <= parts.length; index += 1) {
    const current = join(viewDir, ...parts.slice(0, index));
    let stats;
    try { stats = await lstat(current); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (stats.isSymbolicLink()) { await unlink(current); return; }
  }
}

/**
 * 表示/ の下を、正本から作り直した物とバイトで比べる。
 * @returns {Promise<{ missing: string[], stale: string[], extra: string[] }>}  どれも 表示/ からの相対パス（符号位置の順）。
 */
export async function compareRequirementViews(dir, options = {}) {
  const views = renderRequirementViews(await readRequirementSources(dir), { ...options, answerImportRecord: await readAnswerImportRecordText(dir), designs: await readSetDesigns(dir), briefAmendStops: await readBriefAmendStops(dir) });
  return compareViewMap(dir, views);
}
/**
 * まとまり 1 つの承認の 1 枚（表示/承認の1枚-<まとまり>.md）だけを、正本から作り直した物とバイトで比べる（intake approve が、
 * 人が古い 1 枚を見て承認しないように使う。承認の前の表示の古さ）。
 * @returns {Promise<{ path: string|null, state: 'same'|'missing'|'stale'|'no-unit' }>}  path は 表示/ からの相対パス。
 */
export async function compareApprovalSheet(dir, unitName, options = {}) {
  const built = buildViews(await readRequirementSources(dir), { ...options, answerImportRecord: await readAnswerImportRecordText(dir), designs: await readSetDesigns(dir), briefAmendStops: await readBriefAmendStops(dir) });
  const entry = built.approvalIndex.find(item => item.unit === unitName);
  if (!entry) return { path: null, state: 'no-unit' };
  const single = new Map([[entry.md, built.views.get(entry.md)]]);
  const difference = await compareViewMap(dir, single);
  return { path: entry.md, state: difference.missing.length ? 'missing' : difference.stale.length ? 'stale' : 'same' };
}
/**
 * 正本の組のフォルダー（<案件>/docs/product/requirements）から、案件の ID ごとの設計の文書と要求ごとのテスト仕様を読む（readDesignSources）。
 * 表示を書く・比べる・点検する関数は、どれもこれで読んで buildViews に渡す（同じ入力を同じ関数で読む）。
 * フォルダーが docs/product/requirements でなければ、空の組（案件の外を読まない）。
 */
/** 正本の組のフォルダーが案件の中の決まった場所にある時の、骨子の直しの残り（まとまりの承認を止める理由の行。無ければ空）。 */
export async function readBriefAmendStops(dir) {
  const normalized = resolve(dir).replaceAll('\\', '/');
  if (!normalized.endsWith('/docs/product/requirements')) return [];
  return (await import('./requirements-reflect.mjs')).briefAmendStops(resolve(dir, '..', '..', '..'));
}
export async function readSetDesigns(dir) {
  const normalized = resolve(dir).replaceAll('\\', '/');
  if (!normalized.endsWith('/docs/product/requirements')) return { designs: [], testSpecs: [] };
  return readDesignSources(resolve(dir, '..', '..', '..'));
}
/** 正本の組のフォルダーの取り込みの記録の中身（無ければ null）。一覧の口の answerImportRecord に渡す。 */
export async function readAnswerImportRecordText(dir) {
  let text = null;
  try { text = await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return markedAnswerImportRecord(dir, text);
}
/**
 * 取り込みの記録の中身（まだファイルに書いていない物でもよい。無ければ null）に、道具が展開した組の印と、依頼した人の知っている名前を足した物。
 * 取り込みの道でモデルを点検する所は、どこも、生の記録でなくこれを渡す（案内・点検・表示が同じ組として数える）。
 * 印の置き場は 2 つ（依頼の記録の heavyProvenance と、取り込みの記録の expandedBy の依頼の ID）。どちらかにあれば印のある組として扱い、
 * 片方にしか無い依頼は provenanceMismatch で渡す（点検が失敗にし、承認も止まる）。名前は、ファイルの欄でなく、骨子の合意の受領証から組み直す。
 */
export async function markedAnswerImportRecord(dir, text) {
  let record = null;
  if (text !== null) {
    // 記録が読めない形の時は、そのまま渡す（点検が読めないと言う）。
    try { record = JSON.parse(text); } catch { return text; }
    if (!record || typeof record !== 'object' || Array.isArray(record)) return text;
  }
  const inIntake = await readProvenanceIntakes(dir);
  const inRecord = [...new Set((Array.isArray(record?.expandedBy) ? record.expandedBy : []).filter(id => typeof id === 'string' && id))];
  // 3 つ目の手がかり: 印がどちらにも無くても、新しい版の形の受領証（誰に確かめるかを持つ）のある依頼が、展開で「全体に関わること」の文書を
  // 作っていれば、道具が展開した組（両方の印が消えた）。合意だけで展開がまだの依頼・前の版の受領証・2 件目からの依頼では、何も言わない。
  const both = inIntake.length || inRecord.length ? [] : await readExpandedWithoutMark(dir);
  // 印の無い案件では、ファイルの中身のまま（無ければ null）。
  if (!inIntake.length && !inRecord.length && !both.length) return text;
  const mismatch = [...both.map(id => ({ intake: id, missing: 'both' })), ...inIntake.filter(id => !inRecord.includes(id)).map(id => ({ intake: id, missing: 'record' })), ...inRecord.filter(id => !inIntake.includes(id)).map(id => ({ intake: id, missing: 'intake' }))];
  const { provenanceMismatch, ...kept } = record ?? { schemaVersion: ANSWER_IMPORT_RECORD_SCHEMA_VERSION, sections: [] };
  return JSON.stringify({ ...kept, heavyProvenance: true, knownAnswerers: await readKnownAnswerers(dir), ...(mismatch.length ? { provenanceMismatch: mismatch } : {}) });
}
/** 展開が、取り込みの記録に、道具が展開した組の印（expandedBy に依頼の ID）を書く（依頼の記録の印と対になる、2 つ目の置き場）。 */
export async function writeExpandMark(recordPath, intakeId) {
  let record = { schemaVersion: ANSWER_IMPORT_RECORD_SCHEMA_VERSION, sections: [] };
  try { record = parseAnswerImportRecord(await readFile(recordPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error(`取り込みの記録（${ANSWER_IMPORT_RECORD_NAME}）が読めず、展開の印を足せません: ${error.message}`); }
  record.expandedBy = [...new Set([...(Array.isArray(record.expandedBy) ? record.expandedBy : []), String(intakeId)])];
  await mkdir(dirname(recordPath), { recursive: true });
  await atomicWrite(recordPath, `${JSON.stringify(record, null, 2)}\n`);
}
// 依頼の記録（正本の組の隣の intake/<依頼>/intake.json）の全部（読めない物は数えない。名前の順）。
async function readIntakeManifests(dir) {
  const intakeDir = join(dir, '..', 'intake');
  let names = [];
  try { names = (await readdir(intakeDir, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort(); } catch { return []; }
  const found = [];
  for (const name of names) {
    try {
      const manifest = JSON.parse(await readFile(join(intakeDir, name, 'intake.json'), 'utf8'));
      if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) found.push({ name, manifest });
    } catch { /* 読めない依頼の記録は数えない */ }
  }
  return found;
}
// 依頼の記録ごとの、骨子の合意の受領証の「誰に確かめるか」（取り消されていない受領証にある時だけ。無ければ null）。
async function readIntakeAskTo(dir) {
  const root = resolve(dir, '..', '..', '..');
  const { briefAgreedAnswerers, readBriefAgreement } = await import('./intake-brief.mjs');
  const { namedAnswerers } = await import('./requirements-checks.mjs');
  const found = [];
  for (const { name, manifest } of await readIntakeManifests(dir)) {
    let askTo = null, agreed = [];
    try {
      const agreement = await readBriefAgreement(root, manifest);
      // 合意した骨子が今の依頼の記録と同じ版の時だけ: 骨子の 1 枚で、依頼した人が見て合意した・自分で書いた聞く相手（展開が答える人にする人）。
      if (agreement.state === 'valid' && Array.isArray(agreement.receipt?.checks)) {
        const outline = agreement.amended ? manifest.brief?.agreed?.outline : manifest.brief?.outline;
        const chosen = (Array.isArray(agreement.receipt?.briefSheet?.askTo) ? agreement.receipt.briefSheet.askTo : []).filter(entry => entry?.kind === 'named' || entry?.kind === 'other').map(entry => entry.who);
        agreed = briefAgreedAnswerers(outline, agreement.receipt.checks, chosen, (note, names) => namedAnswerers(note, names, null)).names;
      }
      if ((agreement.state === 'valid' || agreement.state === 'stale') && Array.isArray(agreement.receipt?.briefSheet?.askTo)) askTo = agreement.receipt.briefSheet.askTo;
    } catch { /* 受領証を読めない依頼の分は数えない */ }
    found.push({ name, manifest, askTo, agreed });
  }
  return found;
}
// 新しい版の形の受領証があり、展開が済んでいて、その展開が「全体に関わること」の文書を作ったのに、依頼の記録に印の無い依頼の ID。
async function readExpandedWithoutMark(dir) {
  const { OVERALL_PATH } = await import('./intake-issues.mjs');
  return (await readIntakeAskTo(dir)).filter(({ manifest, askTo }) => askTo !== null && manifest.heavyProvenance !== true
    && typeof manifest.brief?.expandedAt === 'string' && manifest.brief.expandedAt !== '' && Array.isArray(manifest.createdDocuments) && manifest.createdDocuments.includes(OVERALL_PATH))
    .map(({ name, manifest }) => String(manifest.id ?? name));
}
/**
 * 依頼した人が骨子の 1 枚の「誰に確かめるか」で選んだ・書いた人の名前。依頼の記録の欄でなく、骨子の合意の受領証（取り消されていない物）から
 * 毎回組み直す（受領証が無い・読めない・取り消された依頼の分は、数えない）。
 */
export async function readKnownAnswerers(dir) {
  const known = [];
  for (const { askTo, agreed } of await readIntakeAskTo(dir)) {
    for (const entry of askTo ?? []) if ((entry?.kind === 'named' || entry?.kind === 'other') && typeof entry.who === 'string' && entry.who.trim()) known.push(entry.who);
    // 骨子の 1 枚に聞く相手として出て合意した人・気になった点の補足に依頼した人が書いた人（合意した骨子と受領証から、毎回組み直す）。
    known.push(...agreed);
  }
  return [...new Set(known)];
}
/** 道具が最初に展開した組の印（heavyProvenance）のある依頼の記録の、依頼の ID（無ければフォルダーの名前）。 */
export async function readProvenanceIntakes(dir) {
  return (await readIntakeManifests(dir)).filter(({ manifest }) => manifest.heavyProvenance === true).map(({ name, manifest }) => String(manifest.id ?? name));
}
/** 依頼の記録のどれかに、道具が最初に展開した組の印があるか。 */
export async function readHeavyProvenance(dir) {
  return (await readProvenanceIntakes(dir)).length > 0;
}
async function compareViewMap(dir, views) {
  const viewDir = join(dir, VIEW_DIRECTORY_NAME);
  await assertViewDirectory(viewDir);
  const actual = await listViewFiles(viewDir);
  const actualSet = new Set(actual);
  const missing = [], stale = [];
  for (const [path, text] of views) {
    if (!actualSet.has(path)) { missing.push(path); continue; }
    const bytes = await readFile(join(viewDir, path));
    if (!bytes.equals(Buffer.from(text, 'utf8'))) stale.push(path);
  }
  const extra = actual.filter(path => !views.has(path));
  return { missing, stale, extra };
}

/**
 * 正本の組を点検する（checkRequirements に、表示が正本と違うことの失敗と、回答の画面の量の知らせと、
 * 回答の記録の画面からの取り込みの節を取り込みの記録（正本の組のフォルダーの 取り込みの記録.json）と照らし合わせた失敗を足す）。
 * @param {string} dir
 * @param {{ tier: 2|3, testRefs?: Record<string, string[]>|null }} options
 * @returns {Promise<{ errors: object[], notices: object[] }>}
 */
export async function checkRequirementSet(dir, options = {}) {
  const sources = await readRequirementSources(dir);
  const { views, result, sheets, importErrors, approvalSummary } = buildViews(sources, { ...options, answerImportRecord: await readAnswerImportRecordText(dir), designs: await readSetDesigns(dir), briefAmendStops: await readBriefAmendStops(dir) });
  const difference = await compareViewMap(dir, views);
  const entry = (code, document, detail) => ({ code, document, line: null, id: null, detail });
  const errors = [...result.errors, ...importErrors];
  const viewPath = path => `${VIEW_DIRECTORY_NAME}/${path}`;
  for (const path of difference.missing) errors.push(entry(VIEW_ERROR_CODE, viewPath(path), '表示が無い（正本から作り直すとできる）'));
  for (const path of difference.stale) errors.push(entry(VIEW_ERROR_CODE, viewPath(path), '表示が正本から作り直した物と違う（手で直したか、正本だけを直したか、ハーネスを更新した。更新の後なら作り直すだけでよく、承認は変わらない）'));
  for (const path of difference.extra) errors.push(entry(VIEW_ERROR_CODE, viewPath(path), '作る物に無いファイルが表示にある'));
  const notices = [...result.notices];
  for (const sheet of sheets) {
    const over = sheet.minutes > ANSWER_SHEET_LIMITS.minutes ? `。目安が ${ANSWER_SHEET_LIMITS.minutes} 分を超える` : '';
    const moved = sheet.nextStopping.length ? `。承認を止める問い ${sheet.nextStopping.length} 件が入りきらず次の回に回った（${sheet.nextStopping.join('、')}）` : '';
    notices.push(entry(VIEW_NOTICE_CODE, viewPath(sheet.page), `字数 ${sheet.characters}、問い ${sheet.questions.length} 件、絵 ${sheet.figures} 枚、目安 ${sheet.minutes} 分${over}${moved}`));
  }
  // approval: まとまりごとの承認を止める物の ID（一覧ごと。往復ごとに比べて、消えた・残った・増えたを数える）。
  return { errors, notices, approval: approvalSummary };
}
