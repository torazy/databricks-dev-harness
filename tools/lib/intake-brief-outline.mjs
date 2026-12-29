// 骨子の段の「整理した骨子」（outline）。AI が JSON のファイルに書き、intake brief outline が形を確かめて依頼の記録の骨子の台帳（brief.outline）に置く。
// - outline の文は「AI の整理」で、人の言葉として数えない（出どころの数え方・必須の項目の判定は、台帳の行の人の言葉と資料だけで決める）。
// - 骨子の 1 枚（decision-page.mjs）は、outline（整理した文）と台帳の行（根拠）を分けて出す。outline の必須の物が無ければ頁を作らない。
// - 仮定（A-01…）と気になった点（C-01…）の ID は、並びの順に道具が振る。
// - 頁の「答えをまとめる」の文（intake-brief-reply.mjs）の形を壊す文は、ここで断る（選択肢の文の「 / 」・「（未回答）」、項目の名前になる文と
//   選択肢の文の「｜」（項目の区切り）など。答えが別の物に化ける・途中で切れるため）。
// - 台帳の行（intake brief set の --answer・--key・--ask・--source）も、ここの見えない字の検査（unsafeCharacter）を使う。
// このモジュールは shared.mjs と、依存を持たない答えの文の形のモジュール（intake-brief-reply.mjs）だけを読む
// （会話の終わりの点検が読む intake-brief.mjs から使うため、重い依存を持たない）。
import { BRIEF_REPLY_BAR_REPLACEMENT, BRIEF_REPLY_HEAD_WORDS, BRIEF_REPLY_ITEM_BAR, BRIEF_REPLY_NOTE_SEPARATOR, BRIEF_REPLY_UNANSWERED } from "./intake-brief-reply.mjs";
import { cleanInline } from "./shared.mjs";

/**
 * 気になった点に付けられる印（任意の欄 aspect）。今は「権限」だけ（requirements-weight.mjs の BRIEF_CONCERN_ASPECTS と同じ値。
 * このモジュールは重い依存を持たないので、ここに同じ値を置く）。
 * 印の付いた点に人が選んだ答えは、展開が要件の文書の「権限」の行に入れ、展開の後に同じ問いをもう 1 回聞かない。
 */
export const OUTLINE_CONCERN_ASPECTS = Object.freeze(["権限"]);

/** 上限（多すぎる骨子を作らせない）。字数は Unicode の文字の数。 */
export const OUTLINE_LIMITS = Object.freeze({
  headline: 400, flow: 80, sketchColumns: 6, sketchRows: 6, sketchCell: 60, caption: 200, scope: 8, scopeText: 200, item: 400,
  assumptions: 7, assumptionText: 200, concerns: 3, question: 200, note: 400, optionsMin: 2, optionsMax: 4, optionLabel: 120, optionEffect: 200, open: 7, openText: 200, ask: 80,
});
export const OUTLINE_FLOW_KEYS = Object.freeze(["who", "when", "sees", "decides"]);
export const OUTLINE_FLOW_LABELS = Object.freeze({ who: "誰が", when: "いつ", sees: "何を見て", decides: "何を決める" });
/** 「AI の受け取りと、その根拠」の節に出す項目（頁の並びの順）。使う人と場面（B-02）は flow、範囲（B-03）は scope に書く。 */
export const OUTLINE_ITEM_IDS = Object.freeze(["B-01", "B-05", "B-06", "B-04", "B-07"]);
/** 気になった点の選択肢の最後に、道具が必ず足す選択肢。 */
export const OUTLINE_ASK_LABEL = "分からない・ほかの人に聞く";
/** 整理した骨子のファイルの置き場の例（依頼の記録のフォルダーの下）。 */
export const OUTLINE_FILE_EXAMPLE = "docs/product/intake/<依頼>/outline.json";
const TOP_KEYS = Object.freeze(["headline", "flow", "sketch", "scope", "items", "assumptions", "concerns", "open"]);
/** open（まだ決まっていないこと）の 1 件が、台帳の「分からない」の行の言い直しだと示す欄 item に書ける項目（骨子の台帳の項目の ID）。 */
export const OUTLINE_OPEN_ITEM_IDS = Object.freeze(["B-01", "B-02", "B-03", "B-04", "B-05", "B-06", "B-07"]);

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
// 字数（Unicode の文字の数）。改行は数えない（流れの句は行を分けて書ける。上限は字の数で決める）。
const count = (text) => [...text.replaceAll("\n", "")].length;
// 頁に書けない字・見えない字（どれも頁の文と、人が会話に貼る答えの文が合わなくなる元になる）。改行・タブは空白に直すので、ここでは数えない。
// - サロゲートの片割れ: 頁に書くと別の字（U+FFFD）になり、項目の名前が頁と合わなくなる。
// - 制御文字（C0・DEL・C1）、ゼロ幅の字（U+200B〜U+200D・U+2060〜U+2064・U+FEFF）、向きを変える字（U+200E・U+200F・U+061C・U+202A〜U+202E・U+2066〜U+2069）。
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNSAFE_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;
/** 文に、頁に書けない字・見えない字があれば、その字の説明（「ゼロ幅の字（U+200B）」など）を返す。無ければ null。 */
export function unsafeCharacter(value) {
  const lone = LONE_SURROGATE.exec(value);
  if (lone) return `サロゲートの片割れ（U+${lone[0].charCodeAt(0).toString(16).toUpperCase()}。絵文字などの字が途中で切れている）`;
  const found = UNSAFE_CHARACTER.exec(value);
  if (!found) return null;
  const code = found[0].charCodeAt(0);
  const kind = code <= 0x9F ? "制御文字" : (code >= 0x200B && code <= 0x200D) || (code >= 0x2060 && code <= 0x2064) || code === 0xFEFF ? "ゼロ幅の字" : "向きを変える字";
  return `${kind}（U+${code.toString(16).toUpperCase().padStart(4, "0")}）`;
}
// 答えの文の行と同じ空白の扱い（全角の空白・タブ・続く空白を 1 つの空白にする）。選択肢の文を、読み取りと同じ形で比べる。
const replyForm = (value) => String(value).replace(/[　\t ]+/gu, " ").trim();
// 1 行の文（改行と続く空白を 1 つの空白にする）。
const inline = (value) => cleanInline(value);
// 流れの句は改行を残す（頁で行を分けて出す）。行ごとに空白を整え、空の行は除く。
const lines = (value) => String(value).split(/\r\n|[\r\n]/).map((line) => cleanInline(line)).filter(Boolean).join("\n");

/**
 * outline の形を確かめ、正規の形（欄の順を決め、空の任意の欄を落とした物）にする。台帳にはこの正規の形だけを置く。
 * @param {unknown} input  JSON を読んだ値
 * @returns {{ outline: object|null, problems: string[] }}  problems は、どこが違うかを 1 件ずつ言う文（空なら outline が使える）
 */
export function normalizeOutline(input) {
  const problems = [];
  if (!isObject(input)) return { outline: null, problems: ["outline は JSON のオブジェクト（{ \"headline\": …, \"flow\": …, \"scope\": … }）で書きます。"] };
  const L = OUTLINE_LIMITS;
  // 文の欄を確かめて返す。required でなく、無い・null の時は undefined。
  const text = (value, where, limit, { required = false, multiline = false } = {}) => {
    if (value === undefined || value === null) { if (required) problems.push(`${where}: 必須です（文を書いてください）。`); return undefined; }
    if (typeof value !== "string") { problems.push(`${where}: 文（文字列）で書きます。`); return undefined; }
    const unsafe = unsafeCharacter(value);
    if (unsafe) { problems.push(`${where}: 頁に書けない字・見えない字があります: ${unsafe}。その字を消して書き直してください。`); return undefined; }
    const cleaned = multiline ? lines(value) : inline(value);
    if (!cleaned) { if (required) problems.push(`${where}: 空です（文を書いてください）。`); return undefined; }
    if (count(cleaned) > limit) problems.push(`${where}: ${limit} 字までです（今は ${count(cleaned)} 字）。短くしてください。`);
    return cleaned;
  };
  const unknownKeys = (value, allowed, where) => {
    for (const key of Object.keys(value)) if (!allowed.includes(key)) problems.push(`${where}: 知らない欄「${cleanInline(key).slice(0, 40)}」があります（書ける欄: ${allowed.join("・")}）。`);
  };
  const list = (value, where, max, { min = 0 } = {}) => {
    if (value === undefined || value === null) { if (min > 0) problems.push(`${where}: 必須です（${min} 件以上）。`); return []; }
    if (!Array.isArray(value)) { problems.push(`${where}: 配列（[ … ]）で書きます。`); return []; }
    if (value.length < min) problems.push(`${where}: ${min} 件以上要ります（今は ${value.length} 件）。`);
    if (value.length > max) problems.push(`${where}: ${max} 件までです（今は ${value.length} 件）。骨子は初期の確認なので、大事な物に絞ってください。`);
    return value;
  };
  // 頁の答えの行の名前にする文（仮定の text・気になった点の question）。名前にできる字が残らない文（句点・空白だけ）は断る
  // （名前が空だと、頁の答えの行「A-01 : ○」を読み取りが読めない）。
  const named = (value, where) => { if (value && !shortName(value)) problems.push(`${where}: 頁の答えの行の名前にできる字がありません（句点・空白だけの文）。文を書いてください。`); };
  // 頁の「答えをまとめる」の文（1 行）は、項目を「 ｜ 」で区切る。項目の名前になる文（仮定の text・気になった点の question）と選択肢の文に
  // 区切りの字があると、答えの文が途中で切れて読めなくなるので断る。
  // 見出しの字（骨子の確認の答え）も同じ: 項目の名前・選択肢の文にあると、読み取りがそこを新しい見出しとして読み、全部 ○ の答えでも合意と読めなくなる。
  const noBar = (value, where) => {
    if (value && value.includes(BRIEF_REPLY_ITEM_BAR)) problems.push(`${where}: 「${BRIEF_REPLY_ITEM_BAR}」（全角の縦棒。頁の答えの文で、項目を分ける区切り）を入れられません。「${BRIEF_REPLY_BAR_REPLACEMENT}」（半角の縦棒）か「・」などに言い換えてください。`);
    if (value && value.includes(BRIEF_REPLY_HEAD_WORDS)) problems.push(`${where}: 「${BRIEF_REPLY_HEAD_WORDS}」（頁の答えの文の見出しの字）を入れられません。「骨子の確かめの答え」などに言い換えてください。`);
  };
  unknownKeys(input, TOP_KEYS, "outline");
  const outline = {};

  outline.headline = text(input.headline, "headline（ひとことで言うと）", L.headline, { required: true });

  outline.flow = {};
  if (!isObject(input.flow)) problems.push("flow（使われ方）: 必須です。{ \"who\": 誰が, \"when\": いつ, \"sees\": 何を見て, \"decides\": 何を決める } の 4 つを短い句で書きます。");
  else {
    unknownKeys(input.flow, OUTLINE_FLOW_KEYS, "flow");
    for (const key of OUTLINE_FLOW_KEYS) outline.flow[key] = text(input.flow[key], `flow.${key}（${OUTLINE_FLOW_LABELS[key]}）`, L.flow, { required: true, multiline: true });
  }

  if (input.sketch !== undefined && input.sketch !== null) {
    if (!isObject(input.sketch)) problems.push("sketch（画面のあら絵）: { \"caption\": …, \"columns\": [ … ], \"rows\": [ [ … ] ], \"note\": … } の形で書きます（任意）。");
    else {
      unknownKeys(input.sketch, ["caption", "columns", "rows", "note"], "sketch");
      const sketch = {};
      const caption = text(input.sketch.caption, "sketch.caption", L.caption);
      if (caption) sketch.caption = caption;
      const columns = list(input.sketch.columns, "sketch.columns（列の名前）", L.sketchColumns, { min: 1 });
      sketch.columns = columns.map((value, index) => text(value, `sketch.columns[${index}]`, L.sketchCell, { required: true }) ?? "");
      const rows = list(input.sketch.rows, "sketch.rows（行）", L.sketchRows, { min: 1 });
      sketch.rows = rows.map((row, rowIndex) => {
        if (!Array.isArray(row)) { problems.push(`sketch.rows[${rowIndex}]: 配列（列の数だけの文）で書きます。`); return []; }
        if (row.length !== columns.length) problems.push(`sketch.rows[${rowIndex}]: 列の数（${columns.length}）と同じ数の文を書きます（今は ${row.length}）。`);
        return row.map((value, cellIndex) => {
          if (value === null || value === undefined || value === "") return "";
          if (typeof value === "number" && Number.isFinite(value)) return String(value);
          return text(value, `sketch.rows[${rowIndex}][${cellIndex}]`, L.sketchCell) ?? "";
        });
      });
      const note = text(input.sketch.note, "sketch.note", L.caption);
      if (note) sketch.note = note;
      outline.sketch = sketch;
    }
  }

  outline.scope = { in: [], out: [] };
  if (!isObject(input.scope)) problems.push("scope（今回やること・やらないこと）: 必須です。{ \"in\": [ やること ], \"out\": [ やらないこと ] } の形で書きます（in は 1 件以上）。");
  else {
    unknownKeys(input.scope, ["in", "out"], "scope");
    outline.scope.in = list(input.scope.in, "scope.in（やること）", L.scope, { min: 1 }).map((value, index) => text(value, `scope.in[${index}]`, L.scopeText, { required: true }) ?? "");
    outline.scope.out = list(input.scope.out, "scope.out（やらないこと）", L.scope).map((value, index) => text(value, `scope.out[${index}]`, L.scopeText, { required: true }) ?? "");
  }

  if (input.items !== undefined && input.items !== null) {
    if (!isObject(input.items)) problems.push("items（項目ごとの整理した文）: { \"B-01\": \"整理した文\", … } の形で書きます。");
    else {
      const items = {};
      for (const key of Object.keys(input.items)) {
        if (key === "B-02") problems.push("items: 使う人と場面（B-02）の整理は flow（使われ方）に書きます。");
        else if (key === "B-03") problems.push("items: 範囲（B-03）の整理は scope（今回やること・やらないこと）に書きます。");
        else if (!OUTLINE_ITEM_IDS.includes(key)) problems.push(`items: 知らない項目「${cleanInline(key).slice(0, 40)}」があります（書ける項目: ${OUTLINE_ITEM_IDS.join("・")}）。`);
      }
      for (const id of OUTLINE_ITEM_IDS) {
        const value = text(input.items[id], `items.${id}`, L.item);
        if (value) items[id] = value;
      }
      if (Object.keys(items).length) outline.items = items;
    }
  }

  const assumptions = list(input.assumptions, "assumptions（AI が置いた仮定）", L.assumptions).map((entry, index) => {
    const where = `assumptions[${index}]`;
    if (!isObject(entry)) { problems.push(`${where}: { \"text\": 仮定, \"why\": 置いた理由 } の形で書きます。`); return null; }
    unknownKeys(entry, ["text", "why"], where);
    const made = { text: text(entry.text, `${where}.text（仮定）`, L.assumptionText, { required: true }) ?? "", why: text(entry.why, `${where}.why（置いた理由）`, L.assumptionText, { required: true }) ?? "" };
    named(made.text, `${where}.text（仮定）`);
    noBar(made.text, `${where}.text（仮定）`);
    return made;
  }).filter(Boolean);
  if (assumptions.length) outline.assumptions = assumptions;

  const concerns = list(input.concerns, "concerns（AI が気になった点）", L.concerns).map((entry, index) => {
    const where = `concerns[${index}]`;
    if (!isObject(entry)) { problems.push(`${where}: { \"question\": 問い, \"note\": 補足, \"options\": [ { \"label\": 選択肢, \"effect\": 選ぶと変わること } ] } の形で書きます。`); return null; }
    unknownKeys(entry, ["question", "note", "options", "aspect"], where);
    const concern = { question: text(entry.question, `${where}.question（問い）`, L.question, { required: true }) ?? "" };
    named(concern.question, `${where}.question（問い）`);
    noBar(concern.question, `${where}.question（問い）`);
    const note = text(entry.note, `${where}.note`, L.note);
    if (note) concern.note = note;
    // aspect（任意の印）: 使う人によって見えるデータが違うかを聞く点にだけ付ける。知らない値は、何を書けばよいかを言って断る。
    if (entry.aspect !== undefined && entry.aspect !== null) {
      const aspect = typeof entry.aspect === "string" ? cleanInline(entry.aspect) : "";
      if (OUTLINE_CONCERN_ASPECTS.includes(aspect)) concern.aspect = aspect;
      else problems.push(`${where}.aspect: 書ける印は「${OUTLINE_CONCERN_ASPECTS.join("」「")}」だけです（指定: ${cleanInline(String(entry.aspect)).slice(0, 40) || "空"}）。使う人によって見えるデータが違うかを聞く点にだけ "aspect": "${OUTLINE_CONCERN_ASPECTS[0]}" を付け、ほかの点には aspect を書きません。`);
    }
    if (!Array.isArray(entry.options)) { problems.push(`${where}.options: 選択肢を ${L.optionsMin}〜${L.optionsMax} 件の配列で書きます（最後の「${OUTLINE_ASK_LABEL}」は道具が足します）。`); concern.options = []; return concern; }
    if (entry.options.length < L.optionsMin || entry.options.length > L.optionsMax) {
      problems.push(`${where}.options: 選択肢は ${L.optionsMin}〜${L.optionsMax} 件です（今は ${entry.options.length} 件。最後の「${OUTLINE_ASK_LABEL}」は道具が足すので書きません）。`);
    }
    concern.options = entry.options.map((option, optionIndex) => {
      const at = `${where}.options[${optionIndex}]`;
      if (!isObject(option)) { problems.push(`${at}: { \"label\": 選択肢, \"effect\": 選ぶと変わること } の形で書きます。`); return null; }
      unknownKeys(option, ["label", "effect"], at);
      const made = { label: text(option.label, `${at}.label`, L.optionLabel, { required: true }) ?? "" };
      const effect = text(option.effect, `${at}.effect`, L.optionEffect);
      if (effect) made.effect = effect;
      // 選択肢の文は、頁の「答えをまとめる」の文で「項目の名前: 選択肢の文 / 補足」の形になる。その形を壊す文は断る（答えが別の選択肢・未回答に化ける）。
      const shown = replyForm(made.label);
      if (shown === replyForm(OUTLINE_ASK_LABEL)) problems.push(`${at}.label: 「${OUTLINE_ASK_LABEL}」は道具が最後に足すので、書きません。`);
      if (shown === BRIEF_REPLY_UNANSWERED) problems.push(`${at}.label: 「${BRIEF_REPLY_UNANSWERED}」は、頁が答えの無い項目に付ける印と同じ文なので、選択肢の文にできません。別の文にしてください。`);
      if (shown.includes(BRIEF_REPLY_NOTE_SEPARATOR)) problems.push(`${at}.label: 選択肢の文に「${BRIEF_REPLY_NOTE_SEPARATOR}」（空白・斜線・空白。頁の答えの文で、答えと補足を分ける区切り）を入れられません。「・」「か」などに言い換えてください。`);
      noBar(made.label, `${at}.label`);
      return made;
    }).filter(Boolean);
    const labels = concern.options.map((option) => replyForm(option.label)).filter(Boolean);
    if (new Set(labels).size !== labels.length) problems.push(`${where}.options: 同じ文の選択肢があります（選択肢は違う文にしてください）。`);
    return concern;
  }).filter(Boolean);
  for (const aspect of OUTLINE_CONCERN_ASPECTS) {
    if (concerns.filter((entry) => entry.aspect === aspect).length > 1) problems.push(`concerns: 印 "aspect": "${aspect}" の付いた点が 2 件あります（同じ事は 1 回だけ聞くので、1 件にまとめてください）。`);
  }
  if (concerns.length) outline.concerns = concerns;

  // 件数の上限は、AI が足す未決（item の無い物）に当てる。道具が出す未決の行の言い直し（item つき）は必須なので、上限に数えない
  // （台帳の「分からない」の行が多い時に、言い直せずに頁を作れなくならないように。言い直しは台帳の行と 1 対 1 で、同じ行の重なりは下で断る）。
  const restatedCount = Array.isArray(input.open) ? input.open.filter((entry) => isObject(entry) && entry.item !== undefined && entry.item !== null).length : 0;
  const open = list(input.open, "open（まだ決まっていないこと）", L.open + restatedCount).map((entry, index) => {
    const where = `open[${index}]`;
    if (!isObject(entry)) { problems.push(`${where}: { \"text\": 決まっていないこと, \"ask\": 聞く相手 } の形で書きます（台帳の「分からない」の行を言い直す時は \"item\": 項目の ID、行が複数の項目は \"key\": 語・題 も）。`); return null; }
    unknownKeys(entry, ["text", "ask", "item", "key"], where);
    const made = { text: text(entry.text, `${where}.text`, L.openText, { required: true }) ?? "" };
    const ask = text(entry.ask, `${where}.ask`, L.ask);
    if (ask) made.ask = ask;
    // item（と key）: この 1 件が、道具が出す未決の行（骨子の台帳の「分からない」の行と、記録の無いデータ・成功の姿）を人が読める文に言い直した物だと示す。
    // 頁の未決の節では、道具の行の代わりにこの文を出す。言い直しは必須（無い行があると頁を作らない）。当たる行が台帳にあるか・言い直していない行が無いかは、
    // 台帳と照らす時（intake brief outline・骨子の 1 枚）に確かめる。
    const given = entry.item === undefined || entry.item === null ? null : typeof entry.item === "string" ? cleanInline(entry.item).toUpperCase() : "";
    const item = given !== null && OUTLINE_OPEN_ITEM_IDS.includes(given) ? given : null;
    const key = text(entry.key, `${where}.key`, L.ask);
    if (given !== null && !item) problems.push(`${where}.item: 骨子の台帳の項目の ID（${OUTLINE_OPEN_ITEM_IDS.join("・")}）で書きます（指定: ${cleanInline(String(entry.item)).slice(0, 40)}）。`);
    else if (item) made.item = item;
    if (key && given === null) problems.push(`${where}.key: key は item（台帳の「分からない」の行の項目の ID）と一緒に書きます。`);
    else if (key) made.key = key;
    return made;
  }).filter(Boolean);
  const restated = open.filter((entry) => entry.item).map((entry) => `${entry.item}${entry.key ? `「${entry.key}」` : ""}`);
  for (const name of new Set(restated.filter((value, index) => restated.indexOf(value) !== index))) problems.push(`open: 台帳の同じ行（${name}）を言い直した物が 2 件あります（1 件にしてください）。`);
  if (open.length) outline.open = open;

  return problems.length ? { outline: null, problems } : { outline, problems };
}

/** 仮定・気になった点の ID（並びの順。1 から）。 */
export const assumptionId = (index) => `A-${String(index + 1).padStart(2, "0")}`;
export const concernId = (index) => `C-${String(index + 1).padStart(2, "0")}`;

/** 気になった点の選択肢（道具が最後に「分からない・ほかの人に聞く」を足す）。値は 1 からの番号。 */
export function concernChoices(concern) {
  const options = Array.isArray(concern?.options) ? concern.options : [];
  return [
    ...options.map((option, index) => ({ value: String(index + 1), label: option.label, ...(option.effect ? { effect: option.effect } : {}), ask: false })),
    { value: String(options.length + 1), label: OUTLINE_ASK_LABEL, ask: true },
  ];
}

/**
 * 頁の答えの行に付ける短い名前（1 行・30 字まで。末尾の句点と、その前の空白は落とす）。
 * 末尾に空白を残さない（頁の答えの行「名前: 答え」を読み取りが空白をそろえて照らすので、名前の末尾の空白は「名前が頁と違う」になる）。
 */
export function shortName(text, limit = 30) {
  const cleaned = cleanInline(String(text ?? "")).replace(/[\s。．.]+$/u, "");
  const characters = [...cleaned];
  return characters.length > limit ? `${characters.slice(0, limit).join("")}…` : cleaned;
}

/** intake brief outline の断りと出力に付ける、形と上限の説明（1 文）。 */
export const OUTLINE_USAGE = `整理した骨子（outline）は JSON で書きます: 必須は headline（ひとことで言うと。2〜4 文・${OUTLINE_LIMITS.headline} 字まで）、flow の who・when・sees・decides（短い句・各 ${OUTLINE_LIMITS.flow} 字まで）、scope.in（やること。1 件以上）。`
  + `任意は sketch（あら絵の表。${OUTLINE_LIMITS.sketchColumns} 列 × ${OUTLINE_LIMITS.sketchRows} 行まで）、scope.out（やらないこと）、items（${OUTLINE_ITEM_IDS.join("・")} の整理した文）、`
  + `assumptions（AI が置いた仮定と置いた理由。${OUTLINE_LIMITS.assumptions} 件まで）、concerns（気になった点。${OUTLINE_LIMITS.concerns} 件まで。選択肢 options は { \"label\": 文, \"effect\": 選ぶと変わること（任意） } を ${OUTLINE_LIMITS.optionsMin}〜${OUTLINE_LIMITS.optionsMax} 件。文字列の配列にしない。使う人によって見えるデータが違うかを聞く点には、任意の印 \"aspect\": \"${OUTLINE_CONCERN_ASPECTS[0]}\" を 1 件だけ付けられる。印の付いた点に人が選んだ答えは要件の文書の「${OUTLINE_CONCERN_ASPECTS[0]}」の行に入り、展開の後に同じ問いをもう 1 回聞かない）、open（まだ決まっていないことと聞く相手。${OUTLINE_LIMITS.open} 件まで。道具が出す未決の行（台帳に「分からない」と記録した事と、記録の無いデータ・成功の姿）は、必ず open で人が読める文に言い直し、その 1 件に item（台帳の項目の ID。行が複数の項目は key も）を付ける。言い直していない行があると、頁を作れない）。scope は in・out とも ${OUTLINE_LIMITS.scope} 件まで。`
  + `字数は改行を数えない。選択肢の文に「${BRIEF_REPLY_NOTE_SEPARATOR}」（頁の答えの文の区切り）と「${BRIEF_REPLY_UNANSWERED}」は使えない。仮定の text・気になった点の question・選択肢の文に「${BRIEF_REPLY_ITEM_BAR}」（全角の縦棒。頁の答えの文で項目を分ける区切り）と「${BRIEF_REPLY_HEAD_WORDS}」（頁の答えの文の見出しの字）は使えない。サロゲートの片割れ・制御文字・ゼロ幅の字・向きを変える字のある文は断る。`;
