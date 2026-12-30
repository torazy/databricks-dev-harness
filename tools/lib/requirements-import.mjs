// 回答の画面の書き出し（JSON）を、形 3 の要件の正本の回答の記録に足す（取り込みの CLI `requirements import`）。
//
// 決まり:
// - 取り込むのは回答の画面が書き出した JSON だけ（format requirements-answer/1。64 KiB まで。形の違う物は断る）。写す文字（【要件の回答】）は
//   取り込まない（会話の答えとして扱う）。書き出しの中の自己申告（exportedAt・counts・unconfirmed）には頼らず、正本から作り直した回答用紙で確かめる。
// - 正本から回答用紙を作り直し（表示/ は読まない）、答える人の版（回答用紙の中身と、答えの後に出す伏せた行の文の sha256 の頭 12 桁）が
//   書き出しの version と違えば断る（人が画面で見た文と今の正本の文が違う。伏せた行の文を書き出しの後に書き換えた時も）。
//   答える人・問いの ID・番号・重さ・記号・印の行の ID が用紙と合わなければ断る。重い問いの「おすすめでよい」（rec）は断る。
// - 表示の記号を、作った記録の relabels で正本の記号に戻し、候補の文を添える。答えの無い問い・印の無い行・伏せた行は
//   「確かめていない」の行として残す（答えの列は空。答えには数えない）。例の問いの行の未決の列には、用紙がその問いに「あわせて」
//   入れた未決の ID を書く（決まった答えなら、点検の反映がその未決が開いたままなのを失敗にする）。
// - 回答の記録に、書き出し 1 つごとに節「## 画面からの取り込み（答える人、版 12 桁、書き出し 12 桁）」を足す（ほかの正本は変えない）。
//   書き出しの印は、検査を通した JSON を鍵の順に正規化した物の sha256 の頭 12 桁。同じ印の節があれば足さない（取り込み済み）。
// - 経路は CLI が決める。語は screen で、道を添える。道は file の控え（既定）と board（受領の記録 --board-receipt を渡した時だけ）。
//   board の道は、board が受けた順で決めた最初の答えの受領と書き出しを照らし合わせ、合わなければ断る（parseBoardReceipt・matchReceipt）。
//   受領に最初の答えのある重い問いは、記録の「最初の答え」「見立てを見た」を受領の値で書く（書き出しが sawAi: false でも）。
//   取り込みの記録の 1 件に受領のパス（案件の根からの相対）と受領のバイトの sha256 を足す。受領のファイルは消さない（作業の記録）。
// - 足した節の sha256 を、取り込みの記録（正本の組のフォルダーの 取り込みの記録.json）に残す。作った日時は入れない。
//   印を付けた行は、節の表の文の指紋の列（MARK_PRINT_COLUMN）に画面に出した行の文の指紋（markRowFingerprint）を書く（点検と承認の止めが、
//   印の後に文が変わった行の印を数えないため。screenMarkState）。指紋は節の中にあるので、節の sha256 が守る。
//   画面に出した文と今の正本の文が同じことは、版（回答用紙の md と、答えの後に出す伏せた行の文から作る）の一致で確かめる。
//   点検（checkRequirementSet → checkAnswerImports）が節と記録を照らし合わせ、書き換え・消した節・記録に無い節を失敗にする。
// - 書き出しに指紋（prints。問い・印の行・絵ごとの 12 桁。回答の画面のデータの写し）があり、答える人の版が今の用紙と違う時は、断らずに
//   問い・行・絵を 1 件ずつ今の指紋と照らす（matchPrints）。指紋の合う物だけを取り込み、合わない物は理由つきで、もう閉じた問いへの答えは
//   食い違いとして、節の表の ID の無い行に残す（答えには数えない）。指紋の無い前の版の書き出しは、全体の版の照らし合わせのまま。
// - 書き込みは依頼の作成と同じロックの中で行い、足した後に 表示/ を作り直して書く。
// 守り方の限界: JSON を受けるので、AI が書き出しを作ることは技術的にはできる（規範で止める）。節と記録の両方を書き換えると点検でも見つからない
// （指紋の列の書き換えも同じ）。
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  ANSWER_IMPORT_HEADING, ANSWER_IMPORT_RECORD_NAME, ANSWER_IMPORT_RECORD_SCHEMA_VERSION, DEFER_WHENS, MARK_PRINT_COLUMN, WORDS_LINK_COLUMNS, WORDS_LINK_HEADING, checkRequirements, missingWordLinkRows, reflectGuide, NO_TEXT_ANSWER, UNKNOWN_ANSWER, answerImportSections, askAnswer, deferAnswer, markRowFingerprint, parseAnswerImportRecord,
  UNCONFIRMED_QUESTION_SUFFIX, waitingAnswererLine, WORDS_LINK_NOTE,
} from './requirements-checks.mjs';
import { parseRequirementSet, readRequirementSources } from './requirements-model.mjs';
import { answerPageData, markedAnswerImportRecord, readAnswerImportRecordText, relabelChoices, writeRequirementViews } from './requirements-views.mjs';
import { atomicWrite, exists, pathInside, withWaitingLock } from './shared.mjs';
import { requirementsNextSteps } from './requirements-next-steps.mjs';
import { cellReadyGuide } from './requirements-reflect.mjs';
import { intakeTitleAspect, isOpenIssue } from './requirements-weight.mjs';

export const ANSWER_EXPORT_FORMAT = 'requirements-answer/1';
export const ANSWER_EXPORT_LIMIT_BYTES = 64 * 1024;
export const REQUIREMENTS_SET_DIRECTORY = 'docs/product/requirements';
// 経路の語と道。道は CLI が決める（引数の --via は取らない）。
export const IMPORT_ROUTE_WORD = 'screen';
export const IMPORT_ROADS = Object.freeze({ file: 'file の控え', board: 'board' });
export const BOARD_RECEIPT_SCHEMA_VERSION = 1;
export const IMPORT_COLUMNS = Object.freeze(['質問', 'ID', '答え（原文）', '答えた人', '未決', '版', '書き出し', '経路', '印', '正本の記号', '最初の答え', '見立てを見た', '見た後に変えた', MARK_PRINT_COLUMN]);
const LOCK_PATH = 'docs/product/intake/.create';
const HEX12 = /^[0-9a-f]{12}$/;
const MARKS = Object.freeze(['○', '×', '？']);
const MARK_WORDS = Object.freeze({ '○': 'そのとおり', '×': '違う', '？': '分からない' });
const CHOICE_WORDS = Object.freeze({ free: '直して書く', unknown: '分からない', ask: 'ほかの人に聞く', rec: 'おすすめ' });
const UNCONFIRMED = UNCONFIRMED_QUESTION_SUFFIX;
// 画面をたどった道の始まり（書き出しの walks の中の値）と、節に書く言葉。
const WALK_START = 'start';
const WALK_START_WORD = '（はじめ）';

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const sha256Bytes = bytes => createHash('sha256').update(bytes).digest('hex');
const HEX64 = /^[0-9a-f]{64}$/;
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isString = value => typeof value === 'string';
const isCount = value => Number.isSafeInteger(value) && value >= 0;

class ImportRefused extends Error {}
const refuse = message => { throw new ImportRefused(message); };

// ---- 書き出しの形 ----

function exactKeys(value, keys, label, optional = []) {
  if (!isObject(value)) refuse(`${label} がオブジェクトでない。`);
  for (const key of Object.keys(value)) if (!keys.includes(key) && !optional.includes(key)) refuse(`${label} に知らない鍵「${key}」がある。`);
  for (const key of keys) if (!Object.hasOwn(value, key)) refuse(`${label} に鍵「${key}」が無い。`);
}

/**
 * 書き出しの JSON の形を確かめる（用紙との照合はしない）。違えば ImportRefused。
 * @param {unknown} value
 */
export function validateAnswerExport(value) {
  exactKeys(value, ['format', 'sheet', 'person', 'version', 'exportedAt', 'questions', 'marks', 'figures', 'figureNote', 'walks', 'walkNote', 'other', 'counts', 'unconfirmed'], '書き出し', ['prints']);
  if (Object.hasOwn(value, 'prints')) {
    exactKeys(value.prints, ['qs', 'marks', 'figs'], '書き出しの prints');
    for (const key of ['qs', 'marks', 'figs']) {
      if (!isObject(value.prints[key]) || !Object.values(value.prints[key]).every(print => isString(print) && HEX12.test(print))) refuse(`書き出しの prints の ${key} が、12 桁の 16 進の指紋の表でない。`);
    }
  }
  if (value.format !== ANSWER_EXPORT_FORMAT) refuse(`書き出しの format が ${ANSWER_EXPORT_FORMAT} でない。`);
  for (const key of ['sheet', 'person', 'exportedAt', 'figureNote', 'walkNote', 'other']) if (!isString(value[key])) refuse(`書き出しの ${key} が文字列でない。`);
  if (!HEX12.test(value.version)) refuse('書き出しの version が 12 桁の 16 進でない。');
  if (!Array.isArray(value.questions)) refuse('書き出しの questions が配列でない。');
  for (const question of value.questions) {
    exactKeys(question, ['id', 'n', 'heavy', 'choice', 'text', 'who', 'firstChoice', 'sawAi', 'changedAfterAi'], '書き出しの問い', ['defer']);
    // 「分からない」の続き（決まらないまま作り始めてよいか）。「よい」は、いつまで・誰が決めるか・それまでの扱いがそろった時だけ。
    if (Object.hasOwn(question, 'defer')) {
      const defer = question.defer;
      exactKeys(defer, ['ok', 'when', 'who', 'until'], `書き出しの問い ${String(question.id)} の defer`);
      if (typeof defer.ok !== 'boolean' || !['when', 'who', 'until'].every(key => isString(defer[key]))) refuse(`書き出しの問い ${String(question.id)} の defer の形が違う。`);
      if (question.choice !== 'unknown') refuse(`書き出しの問い ${String(question.id)} の defer は、「分からない」を選んだ時だけ書ける。`);
      if (defer.ok) {
        if (!DEFER_WHENS.includes(defer.when)) refuse(`書き出しの問い ${String(question.id)} の「いつまで」が ${DEFER_WHENS.join('・')} のどちらでもない。`);
        if (defer.who.trim() === '' || /[。\r\n]/.test(defer.who)) refuse(`書き出しの問い ${String(question.id)} の「誰が決めるか」が空か、句点・改行を含む。`);
        if (defer.until.trim() === '' || /[\r\n|]/.test(defer.until) || defer.until.includes('。補足: ')) refuse(`書き出しの問い ${String(question.id)} の「それまでの扱い」が空か、改行・縦棒を含む。`);
      }
    }
    if (!isString(question.id) || !Number.isSafeInteger(question.n) || typeof question.heavy !== 'boolean') refuse('書き出しの問いの id・n・heavy の形が違う。');
    if (!(question.choice === null || isString(question.choice)) || !(question.firstChoice === null || isString(question.firstChoice))) refuse(`書き出しの問い ${question.id} の choice・firstChoice の形が違う。`);
    if (!isString(question.text) || !isString(question.who) || typeof question.sawAi !== 'boolean' || typeof question.changedAfterAi !== 'boolean') refuse(`書き出しの問い ${question.id} の形が違う。`);
  }
  if (!Array.isArray(value.marks)) refuse('書き出しの marks が配列でない。');
  for (const mark of value.marks) {
    exactKeys(mark, ['id', 'heavy', 'mark', 'note'], '書き出しの印');
    if (!isString(mark.id) || typeof mark.heavy !== 'boolean' || !(mark.mark === null || MARKS.includes(mark.mark)) || !isString(mark.note)) refuse(`書き出しの印 ${String(mark.id)} の形が違う（印は ○ × ？ か null）。`);
  }
  if (!Array.isArray(value.figures)) refuse('書き出しの figures が配列でない。');
  for (const figure of value.figures) {
    exactKeys(figure, ['n', 'title', 'note'], '書き出しの絵');
    if (!Number.isSafeInteger(figure.n) || !isString(figure.title) || !isString(figure.note)) refuse('書き出しの絵の形が違う。');
  }
  if (!Array.isArray(value.walks) || !value.walks.every(walk => Array.isArray(walk) && walk.every(isString))) refuse('書き出しの walks が文字列の配列の配列でない。');
  exactKeys(value.counts, ['unansweredHeavy', 'unmarkedHeavy', 'unconfirmedLight'], '書き出しの counts');
  if (!Object.values(value.counts).every(isCount)) refuse('書き出しの counts が 0 以上の整数でない。');
  if (!Array.isArray(value.unconfirmed)) refuse('書き出しの unconfirmed が配列でない。');
  for (const item of value.unconfirmed) {
    exactKeys(item, ['kind', 'id', 'heavy'], '書き出しの確かめていない物', ['n']);
    if (!['question', 'figure', 'mark', 'hidden'].includes(item.kind) || !isString(item.id) || typeof item.heavy !== 'boolean' || (Object.hasOwn(item, 'n') && !Number.isSafeInteger(item.n))) refuse('書き出しの確かめていない物の形が違う。');
  }
  return value;
}

// 鍵の順に正規化した JSON（配列の順は保つ）。
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
/** 書き出しの印（検査を通した JSON を鍵の順に正規化した物の sha256 の頭 12 桁）。 */
export const answerExportSha = value => sha256(canonicalJson(value)).slice(0, 12);

/**
 * 書き出しのバイト列を読んで形を確かめる。64 KiB を超える物、JSON でない物、形の違う物は ImportRefused。
 * @param {Buffer|string} bytes
 */
export function parseAnswerExport(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8');
  if (buffer.length > ANSWER_EXPORT_LIMIT_BYTES) refuse(`書き出しが ${ANSWER_EXPORT_LIMIT_BYTES} バイトを超える（${buffer.length} バイト）。`);
  let value;
  try { value = JSON.parse(buffer.toString('utf8').replace(/^﻿/, '')); } catch { refuse('書き出しが JSON として読めない（回答の画面の「書き出す」で作った file を渡してください。写す文字は取り込みません）。'); }
  return validateAnswerExport(value);
}

// ---- board の受領 ----

/**
 * board の受領の記録（board が回答の頁から受けた最初の答えと、受けた書き出し）を読んで形を確かめる。違えば ImportRefused。
 * 受領の JSON の形（鍵はこれだけ。知らない鍵は断る）:
 *   {
 *     "schemaVersion": 1,
 *     "person": "答える人の呼び名（書き出しの person と同じ）",
 *     "version": "回答用紙の版 12 桁（書き出しの version と同じ）",
 *     "sheet": "回答用紙-<呼び名>.md（書き出しの sheet と同じ）",
 *     "receivedAt": "board が書き出しを受けた時刻（ISO 8601 の文字列）",
 *     "exportSha256": "board が受けた書き出しの本文のバイトの sha256（64 桁の 16 進。取り込む file のバイトと同じ物）",
 *     "first": { "<問いの ID>": { "choice": "見立てを開く前に board が受けた答え（表示の記号か free・unknown・ask）", "receivedAt": "受けた時刻" } }
 *   }
 * first は board が見立てを返す前に受けた最初の答え（問いごとに 1 回。後から書き換えない）。
 * @param {Buffer|string} bytes
 */
export function parseBoardReceipt(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8');
  if (buffer.length > ANSWER_EXPORT_LIMIT_BYTES) refuse(`board の受領が ${ANSWER_EXPORT_LIMIT_BYTES} バイトを超える（${buffer.length} バイト）。`);
  let value;
  try { value = JSON.parse(buffer.toString('utf8').replace(/^﻿/, '')); } catch { refuse('board の受領が JSON として読めない。'); }
  exactKeys(value, ['schemaVersion', 'person', 'version', 'sheet', 'receivedAt', 'exportSha256', 'first'], 'board の受領');
  if (value.schemaVersion !== BOARD_RECEIPT_SCHEMA_VERSION) refuse(`board の受領の schemaVersion が ${BOARD_RECEIPT_SCHEMA_VERSION} でない。`);
  for (const key of ['person', 'sheet', 'receivedAt']) if (!isString(value[key]) || value[key] === '') refuse(`board の受領の ${key} が空でない文字列でない。`);
  if (!HEX12.test(value.version)) refuse('board の受領の version が 12 桁の 16 進でない。');
  if (!HEX64.test(value.exportSha256)) refuse('board の受領の exportSha256 が 64 桁の 16 進でない。');
  if (!isObject(value.first)) refuse('board の受領の first がオブジェクトでない。');
  for (const [id, entry] of Object.entries(value.first)) {
    exactKeys(entry, ['choice', 'receivedAt'], `board の受領の first の ${id}`);
    if (!isString(entry.choice) || entry.choice === '' || !isString(entry.receivedAt) || entry.receivedAt === '') refuse(`board の受領の first の ${id} の choice・receivedAt が空でない文字列でない。`);
  }
  return value;
}

/**
 * 受領と書き出しを照らし合わせる。答える人・版・用紙・書き出しのバイトの sha256 が違えば断る。
 * 書き出しで見立てを見た（sawAi: true）重い問いは、受領の first にその問いが無いか、first の choice が書き出しの firstChoice と違えば断る
 * （最初の答えは board が受けた順で決まる。書き出しの自己申告では決めない）。受領の first に書き出しに無い問いがあっても断る。
 * 書き出しが sawAi: false でも受領の first にある重い問いは断らない（board が見立てを返した後に下書きが消えた時など）。
 * 返り値は、受領の first にある重い問いの ID → board が受けた最初の答え（表示の記号）。記録の「最初の答え」「見立てを見た」「見た後に変えた」はこれで決める。
 * @returns {Record<string, string>}
 */
function matchReceipt(receipt, exported, exportBytesSha) {
  if (receipt.person !== exported.person) refuse(`board の受領の答える人「${receipt.person}」が書き出しの「${exported.person}」と違う。`);
  if (receipt.version !== exported.version) refuse(`board の受領の版 ${receipt.version} が書き出しの版 ${exported.version} と違う。`);
  if (receipt.sheet !== exported.sheet) refuse(`board の受領の用紙「${receipt.sheet}」が書き出しの「${exported.sheet}」と違う。`);
  if (receipt.exportSha256 !== exportBytesSha) refuse('board の受領の exportSha256 が、渡した書き出しのバイトの sha256 と違う（board が受けた書き出しと別の物）。');
  const ids = new Set(exported.questions.map(question => question.id));
  for (const id of Object.keys(receipt.first)) if (!ids.has(id)) refuse(`board の受領の first に、書き出しに無い問い ${id} がある。`);
  const boardFirst = {};
  for (const question of exported.questions) {
    if (!question.heavy) continue;
    const first = Object.hasOwn(receipt.first, question.id) ? receipt.first[question.id] : null;
    if (question.sawAi) {
      if (!first) refuse(`重い問い ${question.id} は見立てを見たと書き出しにあるのに、board の受領に最初の答えが無い（board が見立てを返していない）。`);
      if (first.choice !== question.firstChoice) refuse(`重い問い ${question.id} の最初の答え「${question.firstChoice ?? '—'}」が、board が受けた最初の答え「${first.choice}」と違う。`);
    }
    if (first) boardFirst[question.id] = first.choice;
  }
  return boardFirst;
}

// 受領のパスを案件の根からの相対（/ 区切り）にする。根の外の受領は断る。
function receiptPath(root, file) {
  const path = relative(resolve(root), resolve(file));
  if (path === '' || /^\.\.(?:[\\/]|$)/.test(path) || isAbsolute(path)) refuse(`board の受領は案件の中に置いてください（受け取ったパス: ${file}）。`);
  return path.replaceAll('\\', '/');
}

// ---- 用紙との照合 ----

const allowedChoices = question => [...question.cands.map(choice => choice.label), ...(!question.heavy && question.rec ? ['rec'] : []), 'free', 'unknown', 'ask'];

// 回答の画面の止め（requirements-views.mjs）: 答える人の画面が準備中か、取り込む答えの問いが止まったまとまりに属する時は断る
// （何も書かない）。次の手は requirements check と同じ文（requirements-next-steps.mjs）。
function refuseHeldAnswers(exported, sheet, tier) {
  const held = sheet.held;
  if (!held) return;
  const next = requirementsNextSteps(Object.keys(held.reasons), tier).join(' ');
  if (held.preparing) {
    refuse(`${sheet.answerer} の回答の画面は準備中です（AI が埋める物 ${held.total} 件が残り、問い ${held.questions} 件を止めている）。取り込みません。${next}`);
  }
  const ids = (Array.isArray(exported.questions) ? exported.questions : []).map(question => question?.id).filter(id => held.ids.includes(id));
  if (ids.length) {
    refuse(`書き出しの問い ${ids.join('、')} は、AI が埋める物が残るまとまり（${held.units.join('、')}）の問いで、回答の画面に出していない。取り込みません。${next}`);
  }
}

function matchSheet(exported, sheet, data) {
  if (exported.version !== sheet.version) {
    refuse(`書き出しの版 ${exported.version} が、今の正本から作った ${sheet.answerer} の回答用紙の版 ${sheet.version} と違う（正本が変わり、画面に出した文（答えの後に出す行の文を含む）が今の正本の文と違うか、問いの番号や候補の記号がずれた可能性がある。違う版の印は数えない）。次の手: requirements views --write で画面を作り直し、${sheet.page} で答え直して、書き出し直してください。`);
  }
  if (exported.sheet !== data.sheet) refuse(`書き出しの sheet「${exported.sheet}」が回答用紙「${data.sheet}」と違う。`);
  if (exported.questions.length !== data.qs.length) refuse(`書き出しの問いの数 ${exported.questions.length} が回答用紙の ${data.qs.length} と違う。`);
  exported.questions.forEach((question, index) => {
    const expected = data.qs[index];
    if (question.id !== expected.id || question.n !== expected.n || question.heavy !== expected.heavy) refuse(`書き出しの問い ${index + 1} 件目（${question.id}・問 ${question.n}）が回答用紙（${expected.id}・問 ${expected.n}）と合わない。`);
    const allowed = allowedChoices(expected);
    for (const [key, value] of [['choice', question.choice], ['firstChoice', question.firstChoice]]) {
      if (value === null) continue;
      if (value === 'rec' && expected.heavy) refuse(`重い問い ${expected.id} に「AI のおすすめでよい」（${key}: rec）は使えない。`);
      if (!allowed.includes(value)) refuse(`問い ${expected.id} の ${key}「${value}」が回答用紙の記号（${allowed.join('・')}）に無い。`);
    }
  });
  const markable = [...(data.reqs ?? []), ...data.ai].filter(row => row.markable);
  if (exported.marks.length < markable.length) refuse(`書き出しの印の行の数 ${exported.marks.length} が回答用紙の ${markable.length} と違う。`);
  markable.forEach((row, index) => {
    const mark = exported.marks[index];
    if (mark.id !== row.id || mark.heavy !== row.heavy) refuse(`書き出しの印の行 ${index + 1} 件目（${mark.id}）が回答用紙（${row.id}）と合わない。`);
  });
  // 印の付けられる行の後ろは、答えの後に出した伏せた行。用紙の伏せた行のうち、出す問い（after）を持つ物だけを
  // 用紙の並びで受け、その行の after の問いのすべてに答えがあり見立てを見た（sawAi）書き出しでなければ断る（答える前に出した印は受けない）。
  const openable = data.ai.filter(row => row.hidden && Array.isArray(row.after) && row.after.length > 0);
  const byId = new Map(exported.questions.map(question => [question.id, question]));
  const opened = [];
  let cursor = 0;
  exported.marks.slice(markable.length).forEach((mark, offset) => {
    const at = openable.findIndex((row, index) => index >= cursor && row.id === mark.id);
    if (at < 0) refuse(`書き出しの印の行 ${markable.length + offset + 1} 件目（${mark.id}）が回答用紙の印の行にも、答えの後に出す行にも無い（並びが違う）。`);
    const row = openable[at];
    if (mark.heavy !== row.heavy) refuse(`書き出しの印の行 ${markable.length + offset + 1} 件目（${mark.id}）の重さが回答用紙と合わない。`);
    const missing = row.after.filter(id => { const question = byId.get(id); return !question || question.choice === null || question.sawAi !== true; });
    if (missing.length) refuse(`書き出しの印の行 ${mark.id} は答えの後に出す行なのに、結ぶ問い ${missing.join('、')} の答えが無いか、見立てを見ていない。`);
    opened.push({ ...row, opened: true });
    cursor = at + 1;
  });
  if (exported.figures.length !== data.figs.length || exported.figures.some((figure, index) => figure.n !== data.figs[index].n || figure.title !== data.figs[index].title)) refuse('書き出しの絵が回答用紙の絵と合わない。');
  return [...markable, ...opened];
}

// ---- 問い・行・絵ごとの指紋との照合 ----

const REJECT_REASONS = Object.freeze({
  questionChanged: '問いの文か候補か AI のおすすめが、答えた時の画面と違う（その問いで伏せていた行の文が変わった時も）',
  questionGone: '今の回答用紙に、この問いが無い（次の回に回ったか、答える人が変わった）',
  questionClosed: 'もう閉じた問いへの答え',
  rowChanged: '行の文が、印を付けた時の画面と違う',
  rowGone: '今の回答用紙に、印を付けられるこの行が無い',
  figureChanged: '絵が、書き込んだ時の画面と違う',
});
const rawAnswer = item => (item.choice === 'unknown' ? unknownAnswerText(item) : [item.choice === 'free' ? null : (item.choice === 'rec' ? 'AI のおすすめでよい' : `選んだ記号 ${item.choice}`), item.choice === 'ask' && item.who.trim() ? `聞く人 ${item.who.trim()}` : null, item.text.trim() ? `書いた文: ${item.text.trim()}` : null].filter(Boolean).join('。') || '（文は無い）');
/**
 * もう閉じた問いへの答えを、答えの列と同じ言い方の文にする（候補の記号を、候補の文に戻す）。same は、その人の最も後の答えと同じ文か
 * （前の画面をもう一度書き出しただけの答えは、食い違いに数えない）。空の答えは null。記号が今の候補に無い時は、書き出しのままの文。
 */
function closedAnswer(model, person, item, issue, example) {
  const row = issue ?? example, choices = row.candidates?.choices ?? [];
  const mapped = item.heavy && choices.length ? relabelChoices(item.id, choices) : { shown: choices, map: {} };
  const question = { id: item.id, kind: issue ? 'ISS' : 'EX', heavy: item.heavy, text: issue ? issue.title : example.scene, cands: mapped.shown, rec: issue ? issue.recommendation ?? null : null };
  if (/^[^a-z]/.test(item.choice) && !mapped.shown.some(choice => choice.label === item.choice)) return { text: rawAnswer(item), same: false };
  const answer = answerOf(model, question, item, { [item.id]: mapped.map }).answer;
  if (answer === null) return null;
  const plain = text => String(text ?? '').replace(/<br\s*\/?>/g, '\n').replaceAll('\\|', '|').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const last = model.answers.filter(entry => entry.id === item.id && String(entry.answeredBy ?? '').trim() === person && entry.columns?.['書き出し'] && String(entry.answer ?? '').trim() !== '' && entry.answer !== '—').at(-1);
  return { text: answer, same: last !== undefined && plain(last.answer) === plain(answer) };
}

/**
 * 用紙の全体の版が違う書き出しを、問い・印の行・絵ごとの指紋で今の用紙と照らす。指紋の合う物だけを、今の用紙の並びに合わせた書き出しと
 * データにして返す（renderImportSection にそのまま渡せる形）。合わない物のうち、答え・印・書き込みのある物は rejected（理由つき）、
 * もう閉じた問いへの答えは conflicts に入れる（何も書いていない物は入れない）。記号が用紙に無い答えは、今までどおり全体を断る。
 */
function matchPrints(exported, data, model) {
  if (exported.sheet !== data.sheet) refuse(`書き出しの sheet「${exported.sheet}」が回答用紙「${data.sheet}」と違う。`);
  const rejected = [], conflicts = [], questions = [], qs = [];
  const currentQuestions = new Map(data.qs.map(question => [question.id, question]));
  for (const item of exported.questions) {
    const question = currentQuestions.get(item.id);
    const answered = item.choice !== null;
    if (!question) {
      const issue = model.issues.find(entry => entry.id === item.id);
      const example = issue ? null : model.examples.find(entry => entry.id === item.id);
      const closed = (issue && !isOpenIssue(issue)) || Boolean(example?.answer?.answered);
      if (!answered) continue;
      const late = closed ? closedAnswer(model, exported.person, item, issue, example) : null;
      if (closed && (late === null || late.same)) continue;
      (closed ? conflicts : rejected).push({ kind: 'question', id: item.id, reason: closed ? REJECT_REASONS.questionClosed : REJECT_REASONS.questionGone, text: late?.text ?? rawAnswer(item) });
      continue;
    }
    const seen = exported.prints.qs[item.id];
    if (!seen || seen !== data.prints.qs[item.id] || item.heavy !== question.heavy) {
      if (answered) rejected.push({ kind: 'question', id: item.id, reason: REJECT_REASONS.questionChanged, text: rawAnswer(item) });
      continue;
    }
    const allowed = allowedChoices(question);
    for (const [key, value] of [['choice', item.choice], ['firstChoice', item.firstChoice]]) {
      if (value === null) continue;
      if (value === 'rec' && question.heavy) refuse(`重い問い ${question.id} に「AI のおすすめでよい」（${key}: rec）は使えない。`);
      if (!allowed.includes(value)) refuse(`問い ${question.id} の ${key}「${value}」が回答用紙の記号（${allowed.join('・')}）に無い。`);
    }
    questions.push({ ...item, n: question.n });
    qs.push(question);
  }
  const currentRows = new Map([...(data.reqs ?? []), ...data.ai].filter(row => row.markable).map(row => [row.id, row]));
  const marks = [], markable = [];
  for (const item of exported.marks) {
    const row = currentRows.get(item.id);
    const seen = exported.prints.marks[item.id];
    if (!row || !seen || seen !== data.prints.marks[item.id] || item.heavy !== row.heavy) {
      if (item.mark !== null) rejected.push({ kind: 'mark', id: item.id, reason: row ? REJECT_REASONS.rowChanged : REJECT_REASONS.rowGone, text: `${item.mark}${item.note.trim() ? ` ${item.note.trim()}` : ''}` });
      continue;
    }
    marks.push(item);
    markable.push(row);
  }
  const currentFigures = new Map(data.figs.map(figure => [data.prints.figs[figure.title], figure]));
  const figures = [];
  for (const item of exported.figures) {
    const figure = currentFigures.get(exported.prints.figs[item.title]);
    if (!figure) {
      if (item.note.trim()) rejected.push({ kind: 'figure', id: item.title, reason: REJECT_REASONS.figureChanged, text: item.note.trim() });
      continue;
    }
    figures.push({ n: figure.n, title: figure.title, note: item.note });
  }
  return { exported: { ...exported, questions, marks, figures }, data: { ...data, qs, ai: [] }, markable, rejected, conflicts };
}

// ---- 回答の記録の節 ----

// 表のセル: | と改行を逃がす（| は \|、改行は <br>）。空は —。
const cellText = value => {
  const text = String(value ?? '').replace(/\r\n?/g, '\n').trim();
  return text === '' ? '—' : text.replaceAll('|', '\\|').replace(/\n/g, '<br>');
};
const tableRow = cells => `| ${cells.map(cellText).join(' | ')} |`;

function canonicalLabel(question, shown, relabels) {
  if (!question.heavy) return shown;
  const label = relabels?.[question.id]?.[shown];
  if (!label) throw new Error(`重い問い ${question.id} の表示の記号 ${shown} の正本の記号が、作った記録に無い。`);
  return label;
}
function recommendationLabel(model, question) {
  if (question.kind === 'ISS') return model.issues.find(issue => issue.id === question.id)?.recommendationLabel ?? null;
  return model.examples.find(example => example.id === question.id)?.recommendation?.label ?? null;
}
// 正本の記号の候補の文（重くない問いは表示の記号 = 正本の記号。重い問いは付け直した表示の記号から引く）。
function candidateText(question, canonical, relabels) {
  if (!question.heavy) return question.cands.find(choice => choice.label === canonical)?.text ?? null;
  const shown = Object.entries(relabels?.[question.id] ?? {}).find(([, label]) => label === canonical)?.[0];
  return question.cands.find(choice => choice.label === shown)?.text ?? null;
}

function describeChoice(model, question, value, relabels) {
  if (value === null) return { label: null, text: null };
  if (value === 'free') return { label: null, text: null, word: CHOICE_WORDS.free };
  if (value === 'unknown') return { label: null, text: '分からない', word: CHOICE_WORDS.unknown };
  if (value === 'ask') return { label: null, text: '分からない', word: CHOICE_WORDS.ask };
  if (value === 'rec') {
    const label = recommendationLabel(model, question);
    const text = label ? candidateText(question, label, relabels) : null;
    return { label, text: label ? `${label}: ${text ?? '—'}（AI のおすすめでよい）` : `AI のおすすめでよい: ${question.rec}`, word: label ? `${CHOICE_WORDS.rec}（${label}）` : CHOICE_WORDS.rec };
  }
  const label = canonicalLabel(question, value, relabels);
  return { label, text: `${label}: ${candidateText(question, label, relabels) ?? '—'}`, word: label };
}

/** 「分からない」の答えの文（続きの答えがあれば足す。補足はその後ろ）。 */
export function unknownAnswerText(item) {
  const note = String(item.text ?? '').trim();
  return `${item.defer ? deferAnswer(item.defer) : UNKNOWN_ANSWER}${note ? `。補足: ${note}` : ''}`;
}

// 候補の文の終わりが「下に書く）」の候補（選んだだけでは答えにならず、下の欄に書いた文が答えになる）。
const WRITE_BELOW = /下に書く）$/;
function answerOf(model, question, item, relabels) {
  const described = describeChoice(model, question, item.choice, relabels);
  const note = item.text.trim();
  if (item.choice === null) return { ...described, answer: null };
  let answer;
  // 文言は点検・承認と共有の定数（決まっていない答えの文言）。
  if (item.choice === 'free') answer = note === '' ? NO_TEXT_ANSWER : note;
  else if (item.choice === 'unknown') answer = unknownAnswerText(item);
  else if (item.choice === 'ask') answer = `${askAnswer(item.who.trim() || '—')}${note ? `。補足: ${note}` : ''}`;
  else if (WRITE_BELOW.test(candidateText(question, described.label, relabels) ?? '')) {
    // 「（…下に書く）」の候補: 答えは下に書いた文。文が空なら、答えた事に数えない（未回答と同じ。外しはしない）。
    if (note === '') return { label: null, text: null, answer: null };
    // 観点の問い（題の頭に観点の名前がある問い）は、書いた文だけが答え（観点の値になる。候補の文は値に入れない）。
    const title = question.kind === 'ISS' ? model.issues.find(issue => issue.id === question.id)?.title ?? question.text : question.text;
    if (intakeTitleAspect(title) !== null) return { label: null, text: note, word: described.word, answer: note };
    answer = `${described.text}。補足: ${note}`;
  }
  else answer = `${described.text}${note ? `。補足: ${note}` : ''}`;
  return { ...described, answer };
}

/**
 * 回答の記録に足す節の文（LF。末尾に改行 1 つ）を作る（純粋な関数）。
 * boardFirst は board の道で受領の first にあった重い問いの ID → board が受けた最初の答え（表示の記号）。その問いの
 * 「最初の答え」は受領の答えを正本の記号に戻した物、「見立てを見た」は はい、「見た後に変えた」は最終の答えが最初の答えと違うか。
 * ほかの問い（file の道を含む）は書き出しの firstChoice・sawAi・changedAfterAi のまま。
 * @returns {{ heading: string, text: string, rows: number, unconfirmed: number }}
 */
export function renderImportSection({ model, exported, exportSha, sheet, data, markable, road, boardFirst = null, rejected = [], conflicts = [] }) {
  const route = `${IMPORT_ROUTE_WORD}（${road}）`;
  const heading = `${ANSWER_IMPORT_HEADING}（${exported.person}、版 ${sheet.version}、書き出し ${exportSha}）`;
  const common = [sheet.version, exportSha, route];
  const rows = [];
  let unconfirmed = 0;
  exported.questions.forEach((item, index) => {
    const question = data.qs[index];
    const result = answerOf(model, question, item, sheet.relabels);
    const received = question.heavy && boardFirst && Object.hasOwn(boardFirst, question.id) ? boardFirst[question.id] : null;
    const first = describeChoice(model, question, received ?? item.firstChoice, sheet.relabels).word ?? null;
    const sawAi = received !== null ? true : item.sawAi;
    const changedAfterAi = received !== null ? item.choice !== received : item.changedAfterAi;
    if (result.answer === null) unconfirmed += 1;
    // 未決の列: 例の問いにあわせた未決（正本から作り直した用紙の alsoIds。書き出しの自己申告には頼らない）。
    // 決まった答えがあれば、点検の反映（answer-not-reflected）がその未決が開いたままなのを失敗にする。
    const linked = Array.isArray(question.alsoIds) && question.alsoIds.length ? question.alsoIds.join(', ') : '—';
    // 質問の列には、画面に見せた短い文でなく、正本の題の全文を書く（未決の問い。答えは、答えた時に本人が見た問いの文に結ぶ）。
    const asked = question.kind === 'ISS' ? model.issues.find(issue => issue.id === question.id)?.title ?? question.text : question.text;
    rows.push([`${asked}${result.answer === null ? UNCONFIRMED : ''}`, question.id, result.answer, exported.person, linked, ...common, '—', result.label,
      first, sawAi ? 'はい' : 'いいえ', changedAfterAi ? 'はい' : 'いいえ', null]);
  });
  // 答えの後に出した伏せた行（markable の opened）は、印があれば印の行として書き、印が無ければ下の伏せた行（確かめていない）のまま。
  const markedHidden = new Set();
  exported.marks.forEach((item, index) => {
    if (markable[index].opened) {
      if (item.mark === null) return;
      markedHidden.add(markable[index].id);
    }
    const definition = model.definitions[markable[index].id];
    const name = definition?.name ?? markable[index].text;
    if (item.mark === null) unconfirmed += 1;
    const answer = item.mark === null ? null : `${item.mark} ${MARK_WORDS[item.mark]}${item.note.trim() ? `: ${item.note.trim()}` : ''}`;
    // 印を付けた行は、画面に出した行の文の指紋（照合した用紙は今の正本から作り直した物で、版が合ったので、今の正本の文が画面に出した文）。
    const print = item.mark !== null && definition ? markRowFingerprint(definition) : null;
    rows.push([`AI が足したこと: ${name}${item.mark === null ? UNCONFIRMED : ''}`, markable[index].id, answer, exported.person, '—', ...common, item.mark, null, null, null, null, print]);
  });
  for (const row of data.ai.filter(entry => entry.hidden && !markedHidden.has(entry.id))) {
    unconfirmed += 1;
    rows.push([`AI が足したこと（答えの後に書きます）${UNCONFIRMED}`, row.id, null, exported.person, '—', ...common, null, null, null, null, null, null]);
  }
  exported.figures.forEach(figure => {
    const note = figure.note.trim();
    if (!note) unconfirmed += 1;
    rows.push([`${figure.title}${note ? '' : UNCONFIRMED}`, null, note || null, exported.person, '—', ...common, null, null, null, null, null, null]);
  });
  const extra = [
    ['絵の問: 絵のとおりに仕事が進むか', exported.figureNote],
    ['画面をたどった道', exported.walks.map(walk => walk.map(step => (step === WALK_START ? WALK_START_WORD : step)).join(' → ')).join(' ／ ')],
    ['画面をたどって気づいたこと', exported.walkNote],
    ['書かれていない仕事・ほかに気づいたこと', exported.other],
  ];
  for (const [label, value] of extra) if (String(value).trim()) rows.push([label, null, value, exported.person, '—', ...common, null, null, null, null, null, null]);
  // 指紋の照らし合わせで外した答えと、もう閉じた問いへの答え（ID の列は空。答えには数えない。人が書いた文を捨てずに残す）。
  for (const entry of conflicts) rows.push([`食い違い（${entry.reason} ${entry.id}）`, null, entry.text, exported.person, '—', ...common, null, null, null, null, null, null]);
  for (const entry of rejected) rows.push([`照らし合わせで外した答え（${entry.id}。${entry.reason}）`, null, entry.text, exported.person, '—', ...common, null, null, null, null, null, null]);
  const lines = [
    `## ${heading}`, '',
    `道具（requirements import）が回答の画面の書き出しから足した節です。AI も人も書き換えません（書き換えると点検が失敗します）。経路: ${route}。記号は正本の記号に戻してあります。答えの列が — の行は「確かめていない」で、答えに数えません。${WORDS_LINK_NOTE}`, '',
    tableRow(IMPORT_COLUMNS), `|${IMPORT_COLUMNS.map(() => '---').join('|')}|`, ...rows.map(tableRow),
  ];
  return { heading, text: `${lines.join('\n')}\n`, rows: rows.length, unconfirmed };
}

// ---- 取り込み ----

async function readRecord(dir) {
  try { return parseAnswerImportRecord(await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { schemaVersion: ANSWER_IMPORT_RECORD_SCHEMA_VERSION, sections: [] };
    throw new Error(`取り込みの記録（${ANSWER_IMPORT_RECORD_NAME}）が読めない: ${error.message}。直してから取り込んでください。`);
  }
}
const recordJson = record => `${JSON.stringify(record, null, 2)}\n`;

/**
 * 書き出しを回答の記録に取り込む。
 * @param {string} root  案件の根（docs/product/requirements/ の親の親の親）
 * @param {{ file: string, tier: 2|3, road?: 'file'|'board', receipt?: string }} options
 *   road は道（既定 file）。board の時は receipt（board の受領の JSON のパス。案件の中）が要り、file の時は渡さない。
 *   board の道は受領と書き出しを照らし合わせ（matchReceipt）、取り込みの記録の 1 件に receipt（案件の根からの相対パス）と receiptSha256 を足す。
 * @returns {Promise<{ status: 'imported'|'already', exportSha: string, answerer: string, version: string, heading: string, document: string, rows?: number, unconfirmed?: number }>}
 */
export async function importAnswerExport(root, { file, tier, road = 'file', receipt = null } = {}) {
  if (!Object.hasOwn(IMPORT_ROADS, road)) throw new Error(`取り込みの道「${road}」は知らない（${Object.keys(IMPORT_ROADS).join('・')}）。`);
  if (![2, 3].includes(tier)) throw new Error('取り込みの段（tier）は 2 か 3 です。');
  if (typeof file !== 'string' || file === '') throw new Error('取り込む書き出しの file を指定してください。');
  if (road === 'board' && (typeof receipt !== 'string' || receipt === '')) throw new Error('board の道の取り込みには、board の受領（receipt）のパスが要ります。');
  if (road !== 'board' && receipt !== null) throw new Error('board の受領（receipt）は board の道でだけ渡します。');
  const info = await stat(file).catch(() => null);
  if (!info || !info.isFile()) refuse(`書き出しの file が無い: ${file}`);
  if (info.size > ANSWER_EXPORT_LIMIT_BYTES) refuse(`書き出しが ${ANSWER_EXPORT_LIMIT_BYTES} バイトを超える（${info.size} バイト）。`);
  const exportBytes = await readFile(file);
  const exported = parseAnswerExport(exportBytes);
  const exportSha = answerExportSha(exported);
  let receiptFields = null;
  let boardFirst = null;
  if (road === 'board') {
    const receiptRelative = receiptPath(root, receipt);
    const receiptInfo = await stat(receipt).catch(() => null);
    if (!receiptInfo || !receiptInfo.isFile()) refuse(`board の受領の file が無い: ${receipt}`);
    if (receiptInfo.size > ANSWER_EXPORT_LIMIT_BYTES) refuse(`board の受領が ${ANSWER_EXPORT_LIMIT_BYTES} バイトを超える（${receiptInfo.size} バイト）。`);
    const receiptBytes = await readFile(receipt);
    boardFirst = matchReceipt(parseBoardReceipt(receiptBytes), exported, sha256Bytes(exportBytes));
    receiptFields = { receipt: receiptRelative, receiptSha256: sha256Bytes(receiptBytes) };
  }
  const dir = pathInside(root, REQUIREMENTS_SET_DIRECTORY);
  const missing = async () => { if (!await exists(dir)) throw new Error(`要件の正本の組（${REQUIREMENTS_SET_DIRECTORY}）がありません。requirements import は形 3 の正本の組がある案件だけで使えます。`); };
  await missing(); // ロックの前にも確かめる（正本の組の無い案件にロックのフォルダーを作らない）。
  return withWaitingLock(pathInside(root, LOCK_PATH), async () => {
    await missing();
    const sources = await readRequirementSources(dir);
    const model = parseRequirementSet(sources);
    const answerDocument = model.documents.find(document => document.part === '回答の記録');
    if (!answerDocument) throw new Error('正本の組に回答の記録（part: 回答の記録）がありません。');
    const record = await readRecord(dir);
    const done = record.sections.find(entry => entry.exportSha === exportSha);
    if (done) return { status: 'already', exportSha, answerer: done.answerer, version: done.version, heading: done.heading, document: done.document };
    // 正本から作り直した回答用紙（答える人の分）と、画面が埋めるデータ（表示/ は読まない）。
    // 表示を書く時（writeRequirementViews）と同じく取り込みの記録を渡す。回答用紙は照合の通った画面の答えで問いが変わる
    // （会話だけの重い例は、画面の答えが入ると問いから外れる）ので、渡さないと版がずれて正しい書き出しを断る。
    const found = answerPageData(sources, { tier, person: exported.person, answerImportRecord: await readAnswerImportRecordText(dir) });
    if (!found && model.answerers.some(answerer => answerer.name === exported.person)) refuse(`${waitingAnswererLine(model, exported.person)}。それまで、この人の書き出しは答えに数えません。`);
    if (!found) refuse(`書き出しの答える人「${exported.person}」が、正本の答える人の表に無い。`);
    refuseHeldAnswers(exported, found.sheet, tier);
    // 用紙の全体の版が違っても、書き出しと今の画面のデータの両方に指紋があれば、問い・行・絵を 1 件ずつ照らす。
    const byPrints = exported.version !== found.sheet.version && isObject(exported.prints) && isObject(found.data.prints) ? matchPrints(exported, found.data, model) : null;
    const taken = byPrints ? byPrints.exported : exported;
    const takenData = byPrints ? byPrints.data : found.data;
    const markable = byPrints ? byPrints.markable : matchSheet(exported, found.sheet, found.data);
    const outside = { rejected: (byPrints?.rejected ?? []).map(({ kind, id, reason }) => ({ kind, id, reason })), conflicts: (byPrints?.conflicts ?? []).map(({ kind, id, reason }) => ({ kind, id, reason })) };
    // 受領の最初の答えも、用紙の記号（候補の記号か free・unknown・ask。重い問いに rec は無い）であることを確かめる。
    for (const [id, choice] of Object.entries(boardFirst ?? {})) {
      const question = found.data.qs.find(entry => entry.id === id);
      const allowed = question ? allowedChoices(question) : [];
      if (choice === 'rec' || !allowed.includes(choice)) refuse(`board の受領の重い問い ${id} の最初の答え「${choice}」が回答用紙の記号（${allowed.join('・')}）に無い。`);
    }
    const section = renderImportSection({ model, exported: taken, exportSha, sheet: found.sheet, data: takenData, markable, road: IMPORT_ROADS[road], boardFirst,
      rejected: byPrints?.rejected ?? [], conflicts: byPrints?.conflicts ?? [] });
    const sourceText = sources.find(source => source.path === answerDocument.path).text;
    const existing = answerImportSections(sourceText).find(entry => entry.heading.includes(`書き出し ${exportSha}`));
    let text = sourceText;
    if (existing) {
      // 節を書いた後、記録を書く前に止まった時: 同じ節なら記録だけを足す。違えば断る（手で書いた節かもしれない）。
      if (existing.text !== section.text) refuse(`回答の記録に同じ書き出しの印（${exportSha}）の節があるが、取り込みの記録に無く、中身も今の取り込みと違う。手で書いた節は消してから取り込み直してください。`);
    } else {
      const newline = sourceText.includes('\r\n') ? '\r\n' : '\n';
      const body = sourceText.endsWith('\n') ? sourceText : `${sourceText}${newline}`;
      text = `${body}${newline}${section.text.replace(/\n/g, newline)}`;
    }
    let added = answerImportSections(text).filter(entry => entry.heading === section.heading);
    if (added.length !== 1) throw new Error(`回答の記録に節「${section.heading}」が ${added.length} 個ある。`);
    // 人が書いた文の行き先の表に、この節の文の行（書き出し・書いた所・文）を足す。AI は、入れた行か入れない理由だけを埋める。
    const linked = withWordLinkRows(text, missingWordLinkRows(parseRequirementSet(sources.map(source => (source.path === answerDocument.path ? { ...source, text } : source))),
      [{ document: answerDocument.path, start: added[0].start, end: added[0].end, linkRequired: true }]), exportSha);
    const tableAdded = linked !== text;
    if (tableAdded) {
      text = linked;
      const again = answerImportSections(text).filter(entry => entry.heading === section.heading);
      if (again.length !== 1 || again[0].sha256 !== added[0].sha256) throw new Error('行き先の表を足すと、取り込みの節の中身が変わる。');
      added = again;
    }
    // 節を書いた後に止まった取り込みを続ける時は、記録も、回答の記録の節の並びと同じ所に足す（並びの違いは、点検が失敗にする）。
    const behind = new Set(answerImportSections(text).filter(entry => entry.start > added[0].start).map(entry => entry.heading));
    const next = record.sections.findIndex(entry => entry.document === answerDocument.path && behind.has(entry.heading));
    record.sections.splice(next < 0 ? record.sections.length : next, 0, {
      document: answerDocument.path, heading: section.heading, exportSha, version: found.sheet.version, answerer: exported.person,
      route: `${IMPORT_ROUTE_WORD}（${IMPORT_ROADS[road]}）`, sectionSha256: added[0].sha256, ...(receiptFields ?? {}),
      // この節の、人が書いた文の 1 文ずつに、行き先（入れた行か入れない理由）を求める（点検の human-words-unlinked）。
      linkRequired: true,
      // 指紋で照らした取り込み（書き出しの版は、答えた時の用紙の版）。
      ...(byPrints ? { matchedBy: 'prints', exportVersion: exported.version } : {}),
    });
    // 反映の案内（この節の答えのうち、AI が正本へ写す物。照らす側と同じ関数から作る）。
    const reflectSources = sources.map(source => (source.path === answerDocument.path ? { ...source, text } : source));
    const reflectModel = parseRequirementSet(reflectSources);
    // 先に点検を回す（答えの反映の漏れを、点検と同じ所から集める）。
    // 記録は、依頼の記録の印と名前を足した物を渡す（道具が展開した組として、案内を作る。生の記録を直に渡さない）。
    checkRequirements({ files: reflectSources, model: reflectModel, tier, answerImportRecord: await markedAnswerImportRecord(dir, recordJson(record)) });
    const reflectSection = [{ document: answerDocument.path, start: added[0].start, end: added[0].end, linkRequired: true }];
    const reflect = cellReadyGuide(reflectGuide(reflectModel, reflectSection), reflectModel, reflectSection);
    if (!existing || tableAdded) await atomicWrite(join(dir, answerDocument.path), text);
    await atomicWrite(join(dir, ANSWER_IMPORT_RECORD_NAME), recordJson(record));
    await writeRequirementViews(dir, { tier });
    // 骨子の直しの未決に「前のまま」「書き直す」と答えた後に、文書に残っている文・戻っていない文（承認の守りと同じ一覧）も案内に足す。
    reflect.push(...briefAmendReflect(await briefAmendLeftoversOf(root)));
    return { status: existing ? 'already' : 'imported', exportSha, answerer: exported.person, version: found.sheet.version, heading: section.heading, document: answerDocument.path, rows: section.rows, unconfirmed: section.unconfirmed,
      matchedBy: byPrints ? 'prints' : 'version', ...outside, reflect };
  }, { label: '依頼の作成' });
}

// 行き先の表に行を足す（純粋な関数）。表があればその終わりに、無ければ、この書き出しの取り込みの節の前に表を置く（ほかの取り込みの節の中身は変えない）。
export function withWordLinkRows(text, rows, exportSha) {
  if (!rows.length) return text;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(newline);
  const cell = value => String(value).replaceAll('|', '\\|').replace(/\s*\n\s*/g, ' ');
  const added = rows.map(row => `| ${row.exportSha} | ${cell(row.place)} | ${cell(row.sentence)} | — | — |`);
  const at = lines.findIndex(line => line.trim() === `## ${WORDS_LINK_HEADING}`);
  if (at >= 0) {
    let first = at + 1;
    while (first < lines.length && !lines[first].startsWith('|') && !lines[first].startsWith('## ')) first += 1;
    if (first < lines.length && lines[first].startsWith('|')) {
      let last = first;
      while (last + 1 < lines.length && lines[last + 1].startsWith('|')) last += 1;
      lines.splice(last + 1, 0, ...added);
      return lines.join(newline);
    }
    lines.splice(at + 1, 0, '', `| ${WORDS_LINK_COLUMNS.join(' | ')} |`, `|${WORDS_LINK_COLUMNS.map(() => '---').join('|')}|`, ...added);
    return lines.join(newline);
  }
  const before = lines.findIndex(line => line.startsWith('## ') && line.includes(`書き出し ${exportSha}`));
  const block = [`## ${WORDS_LINK_HEADING}`, '', `| ${WORDS_LINK_COLUMNS.join(' | ')} |`, `|${WORDS_LINK_COLUMNS.map(() => '---').join('|')}|`, ...added, ''];
  lines.splice(before < 0 ? lines.length : before, 0, ...block);
  return lines.join(newline);
}

/**
 * 骨子の直しの未決の答えのとおりに直っていない所（承認の守りが使う一覧の 1 件ずつ）を、反映の案内にする（純粋な関数）。
 * left は、文書に残っている、直した後に足された文。missing は、「前のまま」と答えたのに戻っていない文。「後のとおり」の時は一覧に無い。
 */
export function briefAmendReflect(problems) {
  return (Array.isArray(problems) ? problems : []).map(problem => {
    const paths = Array.isArray(problem.paths) ? problem.paths : [];
    const said = `骨子の直し「${problem.label}」に、人は「${problem.answer}」と答えた`;
    return { kind: 'brief-amend', question: problem.issue, file: paths[0] ?? null, row: null, table: paths.length ? paths.join('、') : null, paths: [...paths], column: '文書の文', text: problem.text, source: null,
      todo: problem.kind === 'missing' ? `${said}。直しで消したこの文を、元あった所に 1 字も変えずに戻す` : `${said}。この文が残っている文書から、この文を消すか、人の答えのとおりに書き直す` };
  });
}
// 依頼の記録（docs/product/intake/<依頼>/intake.json）ごとに、承認の守りと同じ関数で、直っていない所を集める。読めない依頼の記録は数えない。
// openOnly: 承認が済んだ依頼は見ない（承認の後の文書の直しを、骨子の直しの残りとは数えない）。
export async function briefAmendLeftoversOf(root, { openOnly = false } = {}) {
  const found = [];
  let names = [];
  try { names = (await readdir(join(root, 'docs/product/intake'), { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort(); } catch { return found; }
  const { briefAmendProblems } = await import('./intake-issues.mjs');
  for (const name of names) {
    try {
      const manifest = JSON.parse(await readFile(join(root, 'docs/product/intake', name, 'intake.json'), 'utf8'));
      if (openOnly && manifest?.status === 'accepted') continue;
      found.push(...await briefAmendProblems(root, manifest));
    } catch { /* 読めない依頼の記録は数えない */ }
  }
  return found;
}

export const isImportRefused = error => error instanceof ImportRefused;
