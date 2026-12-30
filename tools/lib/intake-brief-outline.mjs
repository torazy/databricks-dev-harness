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
const TOP_KEYS = Object.freeze(["headline", "flow", "sketch", "scope", "items", "assumptions", "concerns", "open", "askTo", "writes", "amended"]);
/**
 * 骨子の 1 枚の「誰に確かめるか」の 4 つの事（固定）。id は頁の答える項目の ID、key は整理した骨子の askTo.assign の欄の名前、
 * detail は答える人の表に書く中身、aspects はその事に当たる重い非機能の観点（展開が、観点の行と未決の「答える人」に選ばれた人を書く）。
 */
export const OUTLINE_ASK_TOPICS = Object.freeze([
  Object.freeze({ id: "W-01", key: "rules", name: "細かい業務の決まり", detail: null, aspects: Object.freeze([]) }),
  Object.freeze({ id: "W-02", key: "records", name: "記録を何年残すかと、守る社内の決まり", detail: "監査・法規、保持と削除", aspects: Object.freeze(["監査・法規", "保持と削除"]) }),
  Object.freeze({ id: "W-03", key: "data", name: "データの中身と、アプリを動かす場所", detail: "データの中身、配備先と実行の権限", aspects: Object.freeze(["配備先と実行の権限"]) }),
  Object.freeze({ id: "W-04", key: "cost", name: "費用と、外に出してはいけない情報", detail: "費用、機密と出力", aspects: Object.freeze(["費用", "機密と出力"]) }),
]);
/** 「誰に確かめるか」の選択肢の文（依頼した人・ほかの人・分からない。間に、会話か資料に出た名前が入る）と、名前の数・字数の上限。 */
export const OUTLINE_ASK_LABELS = Object.freeze({ requester: "依頼した人（あなた）", other: "ほかの人（名前を書く）", unknown: "分からない" });
export const OUTLINE_ASK_PEOPLE_LIMIT = 4;
/** 範囲の節に出す、このアプリでの登録・変更（整理した骨子の writes）の見出しと、空の時の文。 */
export const OUTLINE_WRITES_LABEL = "このアプリで登録・変更すること";
export const OUTLINE_WRITES_NONE = "見るだけ（登録・変更はしません）";
export const OUTLINE_ASK_NAME_LIMIT = 30;
/** 骨子の 1 枚の確かめる項目の ID の形（直しの入れ先の欄 amended の item に書ける物）。 */
const AMENDED_ITEM = /^(?:S-0[12]|B-0[1-7]|A-\d{2})$/;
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

  // writes（任意）: このアプリでの登録・変更（文の配列）。空の配列は「見るだけ」。欄が無い骨子（前の版の骨子）は、登録や変更をするかを、展開の後に聞く。
  if (input.writes !== undefined && input.writes !== null) {
    if (!Array.isArray(input.writes)) problems.push("writes（このアプリでの登録・変更）: 配列（[ … ]）で書きます。見るだけの時は、空の配列 [] を書きます。");
    else outline.writes = list(input.writes, "writes（このアプリでの登録・変更）", L.scope).map((value, index) => text(value, `writes[${index}]`, L.scopeText, { required: true }) ?? "").filter(Boolean);
  }

  // askTo（任意）: 会話か資料に出た人・役職の名前（people）と、4 つの事ごとの AI の仮の割り当て（assign）。割り当ての無い事は、依頼した人。
  // 名前が台帳の人の言葉か資料の行に出ているかは、記録の時に確かめる（intake brief outline）。名前は、頁の選択肢の文になる。
  if (input.askTo !== undefined && input.askTo !== null) {
    const keys = OUTLINE_ASK_TOPICS.map((topic) => topic.key);
    if (!isObject(input.askTo)) problems.push(`askTo（誰に確かめるか）: { "people": [ 会話か資料に出た人・役職の名前 ], "assign": { ${keys.map((key) => `"${key}": 名前`).join(", ")} } } の形で書きます（任意）。`);
    else {
      unknownKeys(input.askTo, ["people", "assign"], "askTo");
      const people = list(input.askTo.people, "askTo.people（会話か資料に出た人・役職の名前）", OUTLINE_ASK_PEOPLE_LIMIT).map((value, index) => {
        const where = `askTo.people[${index}]`;
        const name = text(value, where, OUTLINE_ASK_NAME_LIMIT, { required: true });
        noBar(name, where);
        if (name && Object.values(OUTLINE_ASK_LABELS).some((label) => replyForm(label) === replyForm(name))) problems.push(`${where}: 頁が出す選択肢と同じ文です（${Object.values(OUTLINE_ASK_LABELS).join("・")}）。人・役職の名前を書いてください。`);
        return name ?? "";
      }).filter(Boolean);
      if (new Set(people.map(replyForm)).size !== people.length) problems.push("askTo.people: 同じ名前が 2 つあります（1 つにしてください）。");
      const assign = {};
      if (input.askTo.assign !== undefined && input.askTo.assign !== null) {
        if (!isObject(input.askTo.assign)) problems.push(`askTo.assign: { ${keys.map((key) => `"${key}": 名前`).join(", ")} } の形で書きます（書かない事は、依頼した人に確かめます）。`);
        else {
          unknownKeys(input.askTo.assign, keys, "askTo.assign");
          for (const topic of OUTLINE_ASK_TOPICS) {
            const name = text(input.askTo.assign[topic.key], `askTo.assign.${topic.key}（${topic.name}）`, OUTLINE_ASK_NAME_LIMIT);
            if (!name) continue;
            if (!people.includes(name)) problems.push(`askTo.assign.${topic.key}（${topic.name}）: people に書いた名前（${people.join("・") || "まだ無い"}）のどれかを書きます（指定: ${name.slice(0, 40)}）。依頼した人に確かめる事は、欄ごと書きません。`);
            else assign[topic.key] = name;
          }
        }
      }
      if (people.length) outline.askTo = { people, ...(Object.keys(assign).length ? { assign } : {}) };
    }
  }

  // amended（任意）: 直しのある合意の後に、AI が「どの項目の直しで、どの欄を変えたか」を書く。展開が、違いと人の直しを結ぶのに使う
  // （頁には出ず、版と違いの計算にも入らない）。
  if (input.amended !== undefined && input.amended !== null) {
    const fieldNames = outlineFields(null).map((entry) => entry.field);
    const amended = list(input.amended, "amended（直しの入れ先）", 12).map((entry, index) => {
      const where = `amended[${index}]`;
      const shape = `{ "item": 直しを書かれた項目の ID（S-01・B-03・A-01 など）, "fields": [ その直しで変えた欄（${fieldNames.join("・")}） ] }`;
      if (!isObject(entry)) { problems.push(`${where}: ${shape} の形で書きます。`); return null; }
      unknownKeys(entry, ["item", "fields"], where);
      const item = typeof entry.item === "string" ? cleanInline(entry.item).toUpperCase() : "";
      if (!AMENDED_ITEM.test(item)) problems.push(`${where}.item: 骨子の 1 枚の確かめる項目の ID（S-01・S-02・B-01〜B-07・A-01 など）で書きます（指定: ${cleanInline(String(entry.item ?? "")).slice(0, 40) || "空"}）。`);
      const fields = Array.isArray(entry.fields) ? entry.fields.map((value) => (typeof value === "string" ? cleanInline(value) : "")) : null;
      if (!fields || !fields.length || fields.some((value) => !fieldNames.includes(value))) problems.push(`${where}.fields: 変えた欄の名前を 1 つ以上、配列で書きます（書ける欄: ${fieldNames.join("・")}）。`);
      return { item, fields: [...new Set(fields ?? [])] };
    }).filter(Boolean);
    if (amended.length) outline.amended = amended;
  }

  return problems.length ? { outline: null, problems } : { outline, problems };
}

/** 直しのある合意の後に、展開が受け付ける「合意した骨子と直した骨子の違い」の数の上限（超えたら、もう一度骨子の 1 枚を見せる）。 */
export const OUTLINE_AMEND_LIMIT = 4;
const OUTLINE_ITEM_LABELS = Object.freeze({ "B-01": "目的", "B-05": "成功の姿", "B-06": "言葉の意味", "B-04": "データ", "B-07": "仮定と未決" });
const NONE_TEXT = "（なし）";

// 整理した骨子の欄を、人が読める 1 行の文にする（違いの前と後に出す）。欄の並びは頁の並び。
function outlineFields(outline) {
  const list = (values) => (values.length ? values.join("、") : NONE_TEXT);
  const sketch = outline?.sketch ? [outline.sketch.caption ?? "", `列: ${outline.sketch.columns.join("・")}`, ...outline.sketch.rows.map((row) => `行: ${row.join("・")}`), outline.sketch.note ?? ""].filter(Boolean).join(" ／ ") : NONE_TEXT;
  // parts は、その欄の文を、要件の文書に入る単位（文・行・1 件）に分けた物（あら絵は文書に入れず、まだ決まっていないことは未決の一覧に入るので、空）。
  const one = (text) => (text ? [text] : []);
  // shown は、人に「足した物・消した物」として見せる単位（どの欄にもある）。1 つの文の欄は文（句点・改行）、あら絵は説明・列・行・補足、
  // 並びの欄は 1 件。parts（承認の守りが、要件の文書と照らす文）とは別に持つ（あら絵の行のように、文書に入らない物も見せる）。
  const sentences = (text) => String(text ?? "").split(/(?<=。)|\n/u).map((part) => part.trim()).filter(Boolean);
  const sketchShown = outline?.sketch ? [outline.sketch.caption ? `説明: ${outline.sketch.caption}` : "", `列: ${outline.sketch.columns.join("・")}`, ...outline.sketch.rows.map((row) => `行: ${row.join("・")}`),
    outline.sketch.note ? `補足: ${outline.sketch.note}` : ""].filter(Boolean) : [];
  const shownOf = {
    headline: sentences(outline?.headline), sketch: sketchShown,
    assumptions: (outline?.assumptions ?? []).map((entry) => `${entry.text}（置いた理由: ${entry.why}）`),
    open: (outline?.open ?? []).map((entry) => `${entry.text}${entry.ask ? `（聞く相手: ${entry.ask}）` : ""}`),
    ...Object.fromEntries(OUTLINE_ITEM_IDS.map((id) => [`items.${id}`, sentences(outline?.items?.[id])])),
  };
  return fieldList().map((entry) => ({ ...entry, shown: shownOf[entry.field] ?? entry.parts }));
  function fieldList() { return [
    { field: "headline", label: "ひとことで言うと", text: outline?.headline ?? NONE_TEXT, parts: one(outline?.headline) },
    ...OUTLINE_FLOW_KEYS.map((key) => ({ field: `flow.${key}`, label: `使われ方（${OUTLINE_FLOW_LABELS[key]}）`, text: String(outline?.flow?.[key] ?? "").replaceAll("\n", "・") || NONE_TEXT, parts: String(outline?.flow?.[key] ?? "").split("\n").filter(Boolean) })),
    { field: "sketch", label: "画面のあら絵", text: sketch, parts: [] },
    { field: "scope.in", label: "今回やること", text: list(outline?.scope?.in ?? []), parts: outline?.scope?.in ?? [] },
    { field: "scope.out", label: "今回やらないこと", text: list(outline?.scope?.out ?? []), parts: outline?.scope?.out ?? [] },
    { field: "writes", label: OUTLINE_WRITES_LABEL, text: Array.isArray(outline?.writes) ? (outline.writes.length ? outline.writes.join("、") : OUTLINE_WRITES_NONE) : NONE_TEXT, parts: outline?.writes ?? [] },
    ...OUTLINE_ITEM_IDS.map((id) => ({ field: `items.${id}`, label: `${OUTLINE_ITEM_LABELS[id]}の受け取り`, text: outline?.items?.[id] ?? NONE_TEXT, parts: one(outline?.items?.[id]) })),
    { field: "assumptions", label: "AI が置いた仮定", text: list((outline?.assumptions ?? []).map((entry) => `${entry.text}（置いた理由: ${entry.why}）`)), parts: (outline?.assumptions ?? []).map((entry) => entry.text) },
    { field: "open", label: "まだ決まっていないこと", text: list((outline?.open ?? []).map((entry) => `${entry.text}${entry.ask ? `（聞く相手: ${entry.ask}）` : ""}`)), parts: [] },
  ]; }
}

/** 骨子の 1 枚の確かめる項目（S-01・B-02 など）の直しが入る、整理した骨子の欄。 */
export function outlineFieldsOfItem(itemId) {
  const id = String(itemId ?? "");
  if (id === "S-01") return ["headline"];
  if (id === "B-02") return OUTLINE_FLOW_KEYS.map((key) => `flow.${key}`);
  if (id === "S-02") return ["sketch"];
  if (id === "B-03") return ["scope.in", "scope.out", "writes"];
  if (OUTLINE_ITEM_IDS.includes(id)) return [`items.${id}`];
  if (/^A-\d{2}$/.test(id)) return ["assumptions"];
  return [];
}

/**
 * 2 つの整理した骨子（形を確かめた物）の違いを、欄ごとに全部返す（書かない）。空白だけの違いは違いに数えない。
 * 気になった点（人が選んで答える問いと選択肢）は、前と後の文にせず、違うかどうかだけを返す（違えば、答えを当てられないので見せ直す）。
 * added は、後の文のうち前に無かった部分、removed は、前の文のうち後で無くなった部分（文・行・1 件の単位。展開が要件の文書に入れる欄だけ。
 * 承認の時に、人の答えのとおりに文書が直っているかを見るのに使う）。
 * shownAdded・shownRemoved は、人に見せる「足した物・消した物」（どの欄でも出る。あら絵は説明・列・行・補足の単位、1 つの文の欄は文の単位）。
 * @returns {{ differences: { field: string, label: string, before: string, after: string, added: string[], removed: string[], shownAdded: string[], shownRemoved: string[] }[], concernsChanged: boolean }}
 */
// あら絵の、列が足された・消された時の「足した物・消した物」（列の違いが無い時・前からある列が 1 つも残らない時は null。今までの出し方のまま）。
// 行は、前からある列の値が全部同じ行どうしを同じ行と見る（同じ行が複数あれば、数だけ対にする）。対にならない行（中身の変わった行・足した行・
// 消した行）は、今までどおり全部出す。説明と補足の違いも出す。
function sketchColumnDifference(before, after, bare) {
  if (!before || !after) return null;
  const has = (list, name) => list.some((other) => bare(other) === bare(name));
  const addedColumns = after.columns.filter((name) => !has(before.columns, name)), removedColumns = before.columns.filter((name) => !has(after.columns, name));
  const kept = before.columns.filter((name) => has(after.columns, name));
  if ((!addedColumns.length && !removedColumns.length) || !kept.length) return null;
  const keyOf = (sketch) => (row) => JSON.stringify(kept.map((name) => bare(row[sketch.columns.findIndex((column) => bare(column) === bare(name))] ?? "")));
  const unpaired = (rows, keys, otherKeys) => { const pool = [...otherKeys]; return rows.filter((row, index) => { const at = pool.indexOf(keys[index]); if (at < 0) return true; pool.splice(at, 1); return false; }); };
  const beforeKeys = before.rows.map(keyOf(before)), afterKeys = after.rows.map(keyOf(after));
  // 足した列は、その列の値も並べる（列の名前だけだと、頼んでいない中身が入った事に気づけない）。
  const valuesOf = (sketch, name) => [...new Set(sketch.rows.map((row) => String(row[sketch.columns.indexOf(name)] ?? "").trim()).filter(Boolean))];
  const words = (sketch) => [sketch.caption ? `説明: ${sketch.caption}` : "", sketch.note ? `補足: ${sketch.note}` : ""].filter(Boolean);
  const only = (list, others) => list.filter((text) => !others.some((other) => bare(other) === bare(text)));
  return {
    added: [...addedColumns.map((name) => { const values = valuesOf(after, name); return `足した列: ${name}${values.length ? `（値: ${values.join("・")}）` : ""}`; }), ...only(words(after), words(before)), ...unpaired(after.rows, afterKeys, beforeKeys).map((row) => `行: ${row.join("・")}`)],
    removed: [...removedColumns.map((name) => `消した列: ${name}`), ...only(words(before), words(after)), ...unpaired(before.rows, beforeKeys, afterKeys).map((row) => `行: ${row.join("・")}`)],
  };
}

export function outlineDifferences(before, after) {
  const bare = (text) => String(text).replace(/[\s　]+/gu, "");
  const left = outlineFields(before), right = outlineFields(after);
  const differences = left.map((entry, index) => ({ field: entry.field, label: entry.label, before: entry.text, after: right[index].text,
    added: right[index].parts.filter((part) => !entry.parts.some((old) => bare(old) === bare(part))),
    removed: entry.parts.filter((part) => !right[index].parts.some((next) => bare(next) === bare(part))),
    shownAdded: right[index].shown.filter((part) => !entry.shown.some((old) => bare(old) === bare(part))),
    shownRemoved: entry.shown.filter((part) => !right[index].shown.some((next) => bare(next) === bare(part))) })).filter((entry) => bare(entry.before) !== bare(entry.after))
    // 違いがあるのに、単位で比べると同じ（並びだけが変わった など）時は、前の文を消した物、後の文を足した物として見せる（両方「なし」にしない）。
    // あら絵で列が足された・消された時: 列の違いを先に出し、前からある列の値が全部同じ行（列の違いだけで変わった行）は並べない。
    .map((entry) => { const columns = entry.field === "sketch" ? sketchColumnDifference(before?.sketch, after?.sketch, bare) : null; return columns ? { ...entry, shownAdded: columns.added, shownRemoved: columns.removed } : entry; })
    .map((entry) => (entry.shownAdded.length || entry.shownRemoved.length ? entry : { ...entry, shownAdded: [entry.after], shownRemoved: [entry.before] }));
  const concerns = (outline) => bare(JSON.stringify((outline?.concerns ?? []).map((entry) => [entry.question, entry.note ?? null, entry.aspect ?? null, (entry.options ?? []).map((option) => [option.label, option.effect ?? null])])));
  // 誰に確かめるか（出た名前と仮の割り当て）も、人が選んで答える物なので、気になった点と同じ扱い（違えば、答えを当てられない）。
  const ask = (outline) => bare(JSON.stringify(outline?.askTo ?? null));
  return { differences, concernsChanged: concerns(before) !== concerns(after), askChanged: ask(before) !== ask(after) };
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
 * 「誰に確かめるか」の 1 つの事の選択肢（値は 1 からの番号）: 依頼した人（あなた）・出た名前・ほかの人（名前を書く）・分からない。
 * who は、選んだ時の答える人の種類（requester・named・other・unknown）。other は、補足の欄に名前を書いた時だけ答えになる。
 */
export function askChoices(outline) {
  const people = Array.isArray(outline?.askTo?.people) ? outline.askTo.people : [];
  return [
    { value: "1", label: OUTLINE_ASK_LABELS.requester, who: "requester" },
    ...people.map((name, index) => ({ value: String(index + 2), label: name, who: "named" })),
    { value: String(people.length + 2), label: OUTLINE_ASK_LABELS.other, who: "other", other: true },
    { value: String(people.length + 3), label: OUTLINE_ASK_LABELS.unknown, who: "unknown" },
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
  + `ほかの任意の欄: writes（このアプリでの登録・変更。文の配列で ${OUTLINE_LIMITS.scope} 件まで。見るだけの時は空の配列 []。書くと範囲の節に出て、登録や変更をするかを展開の後に聞かない）、`
  + `askTo（誰に確かめるか。{ \"people\": [ 会話か資料に出た人・役職の名前（${OUTLINE_ASK_PEOPLE_LIMIT} つまで。台帳の人の言葉か資料の行に字面で出ている名前だけ） ], \"assign\": { ${OUTLINE_ASK_TOPICS.map((topic) => `\"${topic.key}\"（${topic.name}）`).join("・")} に people の名前 } }。assign に書かない事は依頼した人に確かめる）、`
  + `amended（直しのある合意の後だけ。[ { \"item\": 直しを書かれた項目の ID, \"fields\": [ その直しで変えた欄 ] } ]。頁にも版にも入らない）。`
  + `字数は改行を数えない。選択肢の文に「${BRIEF_REPLY_NOTE_SEPARATOR}」（頁の答えの文の区切り）と「${BRIEF_REPLY_UNANSWERED}」は使えない。仮定の text・気になった点の question・選択肢の文に「${BRIEF_REPLY_ITEM_BAR}」（全角の縦棒。頁の答えの文で項目を分ける区切り）と「${BRIEF_REPLY_HEAD_WORDS}」（頁の答えの文の見出しの字）は使えない。サロゲートの片割れ・制御文字・ゼロ幅の字・向きを変える字のある文は断る。`;
