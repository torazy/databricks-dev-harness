// 骨子の 1 枚の「答えをまとめる」が作る文の形と、その読み取り。
// 文は頁の決まった script が作り、人が会話に 1 回貼る。道具（approval create --gate brief --via chat --from-reply）が、会話の記録の人の発言から
// この形の文を探して読む（AI は ○× を書き写さない）。形は固定で、頁の項目の ID と名前（頁を作った時の物）に合わない行は読まない。
//
// 頁が作る文は、改行の無い 1 行（項目の区切りは「 ｜ 」。全角の縦棒 U+FF5C の前後に半角の空白）。複数行の文は、端末によっては最初の改行で送信され、
// 1 行目しか届かないため（会話に 1 回貼るだけで届くようにする）。
//
//   骨子の確認の答え（<依頼の題>・版 <版の先頭 12 桁>） ｜ S-01 ひとこと: ○ ｜ B-03 範囲: × / 対策の記録も入れたい ｜ … ｜ C-01 <名前>: <選んだ選択肢の文> / 補足の文 ｜ この骨子で合意します。
//
// 読む側は、改行でも「｜」でも区切りとして読む（前の版の頁が作った、項目ごとに行を分けた形も読める。混ざっていてもよい）。下では、区切った 1 つを「行」と呼ぶ。
// 見出しの字（骨子の確認の答え（）の前に字がある時（「答えです→骨子の確認の答え（…」）は、前の字を、人が足した文として読む。
// 「｜」が文を壊さないように、項目の名前と選択肢の文の「｜」は整理した骨子の形の検査（intake-brief-outline.mjs）が断り、台帳の行から作る名前と題の「｜」は
// 「|」（半角）に置き換える（briefReplySafe）。頁の script は、直しの欄・補足の欄の「｜」を「|」に、改行を空白に置き換える。
// 見出しの字（骨子の確認の答え（）も同じ扱い: 項目の名前・選択肢の文にあると、読み取りがそこを新しい見出しとして読み、全部 ○ でも合意と読めなくなる。
// 整理した骨子の形の検査が断り、台帳の行から作る名前と題では、括弧を半角に置き換える（briefReplySafe。頁が作る文と、道具が照らす名前の両方が同じ置き換えを通る）。
//
// ○ の項目の直しの欄に文がある時は、人が頁でその項目に「この直しを入れて進める」か「直した物をもう一度見る」を選ぶ。
// 「この直しを入れて進める」の項目は「S-01 ひとこと: ○（直しを入れて進める） / 文」と書く（BRIEF_REPLY_PROCEED）。
// 「直した物をもう一度見る」の項目と、前の版の頁の形は「S-01 ひとこと: ○ / 文」で、今までどおり合意にせず、直して見せ直す。
// 最後の行（合意の行）は、全部が ○ で、選ぶ項目（C）が全部選ばれていて、○ の項目の直しの欄が空か「この直しを入れて進める」の時だけ頁が付ける。
// 見出しの前や項目の行の間や合意の行の後に人が文を足した答えは、合意にしない（足された文は合意の後どこにも入らないため。
// 直して見せ直す）。気になった点（C）の補足の文は合意を止めず、選んだ答えと一緒に記録する。
// このモジュールは依存を持たない（頁の script の定数と読み取りが同じ定数を使う）。

export const BRIEF_REPLY_HEAD = "骨子の確認の答え（";
export const BRIEF_REPLY_AGREE = "この骨子で合意します。";
export const BRIEF_REPLY_MARKS = Object.freeze({ ok: "○", ng: "×", unknown: "？" });
/** ○ の項目に直しの文を書き、頁で「この直しを入れて進める」を選んだ時の印（後ろに「 / 直しの文」が必ず付く）。 */
export const BRIEF_REPLY_PROCEED = `${BRIEF_REPLY_MARKS.ok}（直しを入れて進める）`;
export const BRIEF_REPLY_UNANSWERED = "（未回答）";
/** 名前を書いて答える選択肢（ほかの人）を選んで、名前が空の時に、頁が補足の位置に出す文（読み取りは、名前の無い答えとして読む）。 */
export const BRIEF_REPLY_NAMELESS = "（名前が未記入）";
export const BRIEF_REPLY_NOTE_SEPARATOR = " / ";
export const BRIEF_REPLY_VERSION_LENGTH = 12;
/** 項目の区切りの字（全角の縦棒 U+FF5C）と、頁が項目の間に置く区切り（前後に半角の空白）、区切りに読まれない置き換えの字（半角の縦棒）。 */
export const BRIEF_REPLY_ITEM_BAR = "\uFF5C";
export const BRIEF_REPLY_ITEM_SEPARATOR = ` ${BRIEF_REPLY_ITEM_BAR} `;
export const BRIEF_REPLY_BAR_REPLACEMENT = "|";
/** 見出しの字のうち、括弧の前まで（整理した骨子の形の検査が、項目の名前になる文と選択肢の文で断る字）。 */
export const BRIEF_REPLY_HEAD_WORDS = BRIEF_REPLY_HEAD.slice(0, -1);
/** 見出しの字を、見出しに読まれない字（括弧を半角にした物）に置き換えた形。 */
export const BRIEF_REPLY_HEAD_REPLACEMENT = `${BRIEF_REPLY_HEAD_WORDS}(`;
/**
 * 文の中の項目の区切りの字（｜）を、区切りに読まれない字（|）に置き換え、見出しの字（骨子の確認の答え（）を、見出しに読まれない字（括弧を半角）に置き換える
 * （題・台帳の行から作る名前）。頁が作る文と、読み取りが照らす名前の両方が、この関数を通る。
 */
export const briefReplySafe = (text) => String(text ?? "").replaceAll(BRIEF_REPLY_ITEM_BAR, BRIEF_REPLY_BAR_REPLACEMENT).replaceAll(BRIEF_REPLY_HEAD, BRIEF_REPLY_HEAD_REPLACEMENT);
const HEADING = /^骨子の確認の答え（(.*)・版 ([a-f0-9]{12})）$/u;
const ITEM_ID = /^([SBACW]-\d{2})(?=\s|$)/u;
// 区切り: 行の区切り（CRLF・CR・LF・U+2028・U+2029）と、項目の区切りの字（｜）。
const ITEM_BREAK = new RegExp("\\r\\n|[\\r\\n\\u2028\\u2029\\uFF5C]", "u");
// 見出しの字の手前（見出しの前に字がある時に、前の字を別の行として分ける）。
const BEFORE_HEAD = new RegExp(`(?=${BRIEF_REPLY_HEAD})`, "u");
const MARK_ANSWERS = new Map(Object.entries(BRIEF_REPLY_MARKS).map(([answer, mark]) => [mark, answer]));

/** 1 行目の見出し（依頼の題と、版の先頭 12 桁）。 */
export const briefReplyHeading = (title, version) => `${BRIEF_REPLY_HEAD}${briefReplySafe(title)}・版 ${String(version).slice(0, BRIEF_REPLY_VERSION_LENGTH)}）`;
/** 項目の行の先頭（「S-01 ひとこと」）。頁の data 属性と、読み取りの照らし合わせが同じ文を使う。 */
export const briefReplyName = (item) => `${item.id} ${briefReplySafe(item.name)}`;
/** 選ぶ項目の答えの文（選択肢の文そのまま）。頁の radio の値と、読み取りの照らし合わせが同じ文を使う（1 つの項目の中で選択肢の文は重ならない）。 */
export const briefReplyChoice = (choice) => briefReplySafe(choice.label);

// 行の前後の空白と、全角の空白・続く空白を 1 つの空白にする（字の形は変えない）。
const canon = (line) => String(line).replace(/[　\t ]+/gu, " ").trim();

// 発言の本文を「行」に分ける（改行と「｜」で区切り、見出しの字の手前でも分ける。空白をそろえ、空の行は除く）。
function replyLines(text) {
  return String(text ?? "").split(ITEM_BREAK).flatMap((piece) => piece.split(BEFORE_HEAD)).map(canon).filter(Boolean);
}

/** 発言の本文に、答えの文の見出しの字（骨子の確認の答え（）があるか。行頭でなくても数える（前に字を足した貼り付け・引用の印つきの貼り付けも、貼られた答えとして数える）。 */
export function hasBriefReply(text) {
  return String(text ?? "").includes(BRIEF_REPLY_HEAD);
}

// 見出しの字の先頭が欠けた貼り付けでも残る字（先頭の 2 字を除いた物）と、頁が作る確かめる項目の行の形（「S-01 ひとこと: ○」「B-03 範囲: × / 直し」「A-01 …: （未回答）」）。
const HEAD_TAIL = BRIEF_REPLY_HEAD.slice(2);
const ITEM_LINE = new RegExp(`(?:^|[^A-Za-z0-9])[SBACW]-\\d{2} [^:]+: (?:${[BRIEF_REPLY_PROCEED, ...Object.values(BRIEF_REPLY_MARKS), BRIEF_REPLY_UNANSWERED].join("|")})(?:${BRIEF_REPLY_NOTE_SEPARATOR}|$)`, "u");

/**
 * 発言の本文が、頁の「答えをまとめる」でできた文を貼った物らしいか。見出しの字がある物（hasBriefReply）に加えて、見出しの先頭の字が欠けた貼り付けと、
 * 見出しが無くても頁が作る確かめる項目の行（「S-01 ひとこと: ○」の形）を持つ貼り付けも数える（断る側に倒す。貼り付けらしい発言を、言葉の合意として使わない）。
 */
export function looksLikeBriefReply(text) {
  const value = String(text ?? "");
  return value.includes(BRIEF_REPLY_HEAD) || value.includes(HEAD_TAIL) || replyLines(value).some((line) => ITEM_LINE.test(line));
}

/** 発言の本文の、答えの文の見出しごとの版（先頭 12 桁）。形の合わない見出しは null。見出しが無ければ空。 */
export function briefReplyVersions(text) {
  return replyLines(text).filter((line) => line.startsWith(BRIEF_REPLY_HEAD)).map((line) => HEADING.exec(line)?.[2] ?? null);
}

/**
 * 人の発言の本文から、骨子の確認の答えを読む。見出しが複数あれば、最後の物から後ろを読む。「行」は、改行か「｜」で区切った 1 つ
 * （頁が作る 1 行の文も、前の版の頁が作った複数行の文も読む）。
 * @param {string} text  人の発言の本文
 * @param {{ id: string, kind: 'check'|'choice', name: string, choices?: { value: string, label: string }[] }[]} items  今の頁の項目
 * @returns {null | { block: string, title: string|null, versionPrefix: string|null, agreeLine: boolean,
 *   answers: { id: string, answer: string|null, note?: string, proceed?: true }[], problems: string[], extra: string[], before: string[] }}
 *   見出しの行が無ければ null。answers は頁の項目の順で、答えの無い項目は answer: null（確かめる項目は ok・ng・unknown、選ぶ項目は選択肢の値）。
 *   proceed は、確かめる項目の答えが「○（直しを入れて進める） / 文」の時だけ true（answer は ok、note は直しの文）。
 *   problems は読めない行（頁に無い項目・名前の違う行・形の違う答え・2 度答えた項目）。extra は見出しより後の、項目の行でも合意の行でもない行
 *   （項目の行の間・合意の行の後に人が足した文）。before は同じ発言の、見出しより前の行（人が前に足した文。見出しと同じ行の、見出しの前の字も）。
 */
export function parseBriefReply(text, items) {
  const all = replyLines(text);
  let start = -1;
  all.forEach((line, index) => { if (line.startsWith(BRIEF_REPLY_HEAD)) start = index; });
  if (start < 0) return null;
  const block = all.slice(start);
  const before = all.slice(0, start);
  const heading = HEADING.exec(block[0]);
  const problems = [];
  if (!heading) problems.push("先頭の見出し（骨子の確認の答え（題・版 12 桁））の形が違います");
  const found = new Map();
  const extra = [];
  let agreeLine = false;
  for (const line of block.slice(1)) {
    if (line === BRIEF_REPLY_AGREE) { agreeLine = true; continue; }
    const id = ITEM_ID.exec(line)?.[1];
    if (!id) { extra.push(line); continue; }
    const item = items.find((entry) => entry.id === id);
    if (!item) { problems.push(`${id}: 今の頁に無い項目です`); continue; }
    const prefix = `${canon(briefReplyName(item))}: `;
    if (!line.startsWith(prefix)) { problems.push(`${id}: 項目の名前が今の頁と違います`); continue; }
    if (found.has(id)) { problems.push(`${id}: 2 度答えています`); continue; }
    const rest = line.slice(prefix.length);
    // 書いて答える欄（成功の姿）: 行の残りが、人が書いた文そのまま（空の時は、頁が行を作らない）。
    if (item.kind === "text") {
      if (rest && rest !== BRIEF_REPLY_UNANSWERED) found.set(id, { id, answer: "text", note: rest });
      continue;
    }
    if (item.kind === "choice") {
      // 選択肢の文に「 / 」が入っていても読めるように、選択肢の文の全体で照らす（長い文から）。
      const unanswered = rest === BRIEF_REPLY_UNANSWERED || rest.startsWith(`${BRIEF_REPLY_UNANSWERED}${BRIEF_REPLY_NOTE_SEPARATOR}`);
      const choice = unanswered ? null : [...item.choices].sort((a, b) => b.label.length - a.label.length)
        .find((entry) => { const shown = canon(briefReplyChoice(entry)); return rest === shown || rest.startsWith(`${shown}${BRIEF_REPLY_NOTE_SEPARATOR}`); });
      if (!unanswered && !choice) { problems.push(`${id}: 答えが今の頁の選択肢のどれでもありません`); continue; }
      const head = unanswered ? BRIEF_REPLY_UNANSWERED : canon(briefReplyChoice(choice));
      const tail = rest.slice(head.length + BRIEF_REPLY_NOTE_SEPARATOR.length).trim();
      const note = choice?.other === true && tail === BRIEF_REPLY_NAMELESS ? "" : tail;
      found.set(id, { id, answer: unanswered ? null : choice.value, ...(note ? { note } : {}) });
      continue;
    }
    const cut = rest.indexOf(BRIEF_REPLY_NOTE_SEPARATOR);
    const mark = cut < 0 ? rest : rest.slice(0, cut);
    const note = cut < 0 ? "" : rest.slice(cut + BRIEF_REPLY_NOTE_SEPARATOR.length).trim();
    if (mark === BRIEF_REPLY_PROCEED) {
      // 「直しを入れて進める」は、直しの文が付いた時だけ読む（文の無い印は、頁が作らない形）。
      if (!note) { problems.push(`${id}: 「${BRIEF_REPLY_PROCEED}」に直しの文がありません`); continue; }
      found.set(id, { id, answer: "ok", note, proceed: true });
      continue;
    }
    if (mark !== BRIEF_REPLY_UNANSWERED && !MARK_ANSWERS.has(mark)) { problems.push(`${id}: 答えが ○・×・？ のどれでもありません`); continue; }
    found.set(id, { id, answer: mark === BRIEF_REPLY_UNANSWERED ? null : MARK_ANSWERS.get(mark), ...(note ? { note } : {}) });
  }
  return {
    block: block.join("\n"), title: heading?.[1] ?? null, versionPrefix: heading?.[2] ?? null, agreeLine,
    answers: items.map((item) => found.get(item.id) ?? { id: item.id, answer: null }), problems, extra, before,
  };
}

/**
 * 読んだ答えの判定（合意か、直しの依頼か）。
 * - unanswered: 答えの無い項目（名前を書いて答える選択肢を選んで、名前の無い項目も）。
 * - revise: 直して見せ直す項目（直しの文つき）。× か ？ の確かめる項目と、○ に直しの文があり「直しを入れて進める」でない確かめる項目
 *   （「直した物をもう一度見る」を選んだ物と、前の版の頁の形。合意にせず反映して見せ直す）。選ぶ項目（気になった点）の補足の文は数えない（選んだ答えと一緒に記録する）。
 * - amended: 「○（直しを入れて進める） / 文」の確かめる項目（直しの文つき）。合意を止めない。合意の後に AI が整理した骨子を直し、
 *   展開が、合意した骨子との違いを人に確かめる。
 * - added: 人が足した文（同じ発言の見出しより前の行と、見出しより後の、項目の行でも合意の行でもない行）。あれば合意にしない。
 * - agreed: 読めない行が無く、全部の確かめる項目が、直しの文の無い ○ か「直しを入れて進める」の ○ で、選ぶ項目が全部選ばれていて、足した文が無く、合意の行がある。
 */
export function judgeBriefReply(reply, items) {
  const byId = new Map(reply.answers.map((entry) => [entry.id, entry]));
  // 名前を書いて答える選択肢（other。「誰に確かめるか」の「ほかの人（名前を書く）」）は、名前（補足の文）が無い間は未回答。
  const nameless = (item) => item.kind === "choice" && !byId.get(item.id)?.note && (item.choices ?? []).some((choice) => choice.other === true && choice.value === byId.get(item.id)?.answer);
  const unanswered = items.filter((item) => byId.get(item.id)?.answer == null || nameless(item)).map((item) => item.id);
  const needsFix = (entry) => ["ng", "unknown"].includes(entry?.answer) || (entry?.answer === "ok" && Boolean(entry.note) && entry.proceed !== true);
  const revise = items.filter((item) => item.kind !== "choice" && needsFix(byId.get(item.id)))
    .map((item) => ({ id: item.id, name: item.name, answer: byId.get(item.id).answer, mark: BRIEF_REPLY_MARKS[byId.get(item.id).answer], note: byId.get(item.id).note ?? null }));
  const amended = items.filter((item) => item.kind !== "choice" && byId.get(item.id)?.answer === "ok" && byId.get(item.id).proceed === true && Boolean(byId.get(item.id).note))
    .map((item) => ({ id: item.id, name: item.name, note: byId.get(item.id).note }));
  const added = [...(reply.before ?? []), ...(reply.extra ?? [])];
  const complete = !reply.problems.length && !unanswered.length && !revise.length && !added.length;
  return { unanswered, revise, amended, added, complete, agreed: complete && reply.agreeLine };
}
