// 最初の応答の型。案件が空（依頼の記録・製品の文書・作業記録が 0 件）で、会話の最初の依頼の時に、
// 依頼の時の hook（route）が「言い直し・3〜5 問・答え方」の型を渡す。AI は手順書を読まずに 1 回で問いを返せる。
// - 置き換え: 今の振り分けが「新しい製品」かつ入口が define と読んだ依頼だけ、入口の推定・関門の案内・終わりの文の代わりに型を置く。
// - 足す: それ以外の依頼は、今の案内を 1 字も変えずに残し、その後ろに前置きの 1 文と型を足す。新しく作る依頼かは AI が意味で決める
//   （道具は言い方を当てない。あいさつ・お礼だけの文にだけ何も足さない）。
// - 型の文の正本はこのファイルの定数。skill define-work の「最初の応答」の段落は FIRST_RESPONSE_CORE を 2 字下げた文で、試験で照らす。
// - 案件が空かの判定と資料の数えは readdir と stat だけ（ファイルの中身は読まない）。Git と要件の点検は読み込まない。
// - 型を渡した印は会話の ID ごとに .harness/runtime/first-response/ に置く（依頼の文は書かない）。
// - 関門・承認・policy の判定には関わらない。読めない・分からない時は何も渡さず、hook は今の文のまま。
import { access, readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite, pathInside, redact } from "./shared.mjs";

// 言い直し・問い・答え方（409 字）。型 A・型 B と define-work の段落が同じ文を使う。
export const FIRST_RESPONSE_CORE = [
  "- 言い直し（2〜4 行）: 依頼から分かったことと、分からないこと。",
  "- 問い（3〜5 問）: 人しか知らず、答えで作る物が変わり、資料に答えが無いことだけを聞く。",
  "  - 1 問目は目的と判断の開いた問いにし、選択肢・おすすめ・例文を付けない（形: これを使う人は、その後どんな判断・行動をしますか。最近困った場面を 1 つ教えてください）。",
  "  - 2 問目は使う人と場面（誰が、何人、何をきっかけに、どの頻度で）。",
  "  - 残りは、今回やらないことを必ず入れ、今のやり方、成功の姿、曖昧な語の意味、データの場所と持ち主から、まだ分からない物を選ぶ。語の意味・粒度・データには AI の案を「例」として付けてよい。案には「どれでもない」「分からない」を必ず添え、おすすめの印と既定の選択を付けない。",
  "- 答え方: 番号で短く答えてよい。「分からない」「ほかの人に聞く」も答えになる。「ここまでで進めて」と言える。",
].join("\n");

// 置き換えの型の逃げ道の行。振り分けが新しい製品かつ define と読んでも、作る頼みでない文（レビュー・障害・質問・配備が混ざる文）がある。
// 並びは足す時の前置き（FIRST_RESPONSE_PREFACE）と同じにする。
const NOT_THIS = "直し・配備・レビュー・障害・調査・質問・相談・既にある物の続きと読める時は、この型を使わず、いつもの進め方にする。";
// 繰り返しを防ぐ 1 文（会話の ID が変わる・無い入力で型がもう一度届いても、AI が会話を見て決められる）。
export const FIRST_RESPONSE_ONCE = "この会話でこの型の問いをもう出していれば、問いを繰り返さず、今の発言を答えとして扱う。";
const NOT_WRITTEN = "書かない物: 要件・設計・計画の文書、コード、ひな型、機能や画面の一覧。技術の選択は聞かない。";
// 足す時の前置きの 1 文。今の案内の後ろに、この文・改行・型（NOT_THIS の行を除いた物）の順で足す。
export const FIRST_RESPONSE_PREFACE = "次の段は、この依頼が新しく作る依頼（まだ無い物を作る・用意する・置き換える頼み）の時だけ使い、その時は上の入口の推定と案内より先に、この段のとおりに答える。直し・配備・レビュー・障害・調査・質問・相談・あいさつなら、この段は読み飛ばし、上の案内のとおりに進める。";

// 型 A（資料 0 件）。conditional: 足す時の形（前置きと重なる NOT_THIS の行を除く）。
export function firstResponseTypeA({ conditional = false } = {}) {
  return [
    "最初の応答の型（新しい製品を作る依頼。この案件は、依頼の記録・資料・製品の文書・進行中の作業記録が 0 件）",
    ...(conditional ? [] : [NOT_THIS]),
    FIRST_RESPONSE_ONCE,
    "新しく作る依頼なら、この応答では道具を 1 つも呼ばず、skill（define-work・orchestrate-work）も AGENTS.md も読まず、次の 3 つだけを会話に書いてターンを終える。読む資料が無い事と対象の種類は確かめてある（依頼の文がファイルを名指しした時だけ、それを読む）。画面モックや実装まで頼まれていても同じで、言い直しに「答えの後にその順で進める」と 1 行で書く。",
    FIRST_RESPONSE_CORE,
    NOT_WRITTEN,
    "人の答えが来た次の応答で、define-work を読み、intake create（--summary は最初の依頼の文のまま）で依頼の記録を作り、最初の依頼の言葉と答えを intake brief set で原文のまま記録する。intake approve まで実装を始めない。",
  ].join("\n");
}

// 型 B（資料 1 件以上）。names は renderMaterialNames の戻り値。conditional は型 A と同じ。
export function firstResponseTypeB(count, names, { conditional = false } = {}) {
  return [
    `最初の応答の型（新しい製品を作る依頼。この案件は、依頼の記録・製品の文書・進行中の作業記録が 0 件。資料 ${count} 件）`,
    `読む資料（docs/product/intake/）: ${names}`,
    ...(conditional ? [] : [NOT_THIS]),
    FIRST_RESPONSE_ONCE,
    "新しく作る依頼なら、まず 1 文（受け取ったことと、資料を読んでから伺うこと）を書き、同じ応答で上の資料を全部まとめて読む（並べて呼ぶ。skill とほかの道具は呼ばない）。その次の応答で、次の 3 つだけを会話に書いてターンを終える。資料で分かったことは聞かず、言い直しに「資料から分かったこと（どの資料か）」として書く。資料で目的・使う人と場面・範囲まで分かる時は、問いは 0〜2 問でよい。画面モックや実装まで頼まれていても同じで、言い直しに「答えの後にその順で進める」と 1 行で書く。",
    FIRST_RESPONSE_CORE,
    NOT_WRITTEN,
    "人の答えが来た次の応答で、define-work を読み、intake create（--summary は最初の依頼の文のまま。資料は --source）で依頼の記録を作り、最初の依頼の言葉と答えと資料から読んだことを intake brief set で記録する（人の言葉は原文のまま）。intake approve まで実装を始めない。",
  ].join("\n");
}

// 促しの 1 行（200 字以下）。型を渡した会話の次からの依頼で、依頼の記録・製品の文書・作業記録がまだ無い時に、今の文の後ろへ足す。
// 型の問いへの答えの時・この発言が新しく作る最初の依頼の時・どちらでもない時の 3 つに分けて書く。
export const FIRST_RESPONSE_NUDGE = "この会話で前に「最初の応答の型」を渡していて、依頼の記録がまだありません。この発言が型の問いへの答えなら、問いを繰り返さず、define-work を読み、intake create と intake brief set（最初の依頼の言葉と今の答えを原文のまま）を打つ。この発言が新しく作る最初の依頼なら、上の案内より先に、前に渡した型で答える。どちらでもなければ、この行は読み飛ばす。";
// 促しを足す回数の上限（同じ会話で別の話が続いた時に、毎回足し続けない）。印は残し、同じ会話に型は 2 回渡さない。
export const NUDGE_LIMIT = 3;

// Copilot の会話の始めの控え（依頼の時の文がモデルに届かない版のため。件数を入れる前の字で 319 字）。
export const COPILOT_FALLBACK_LIMIT = 330;
export function copilotFallbackLine(count) {
  return `- この案件には、依頼の記録・製品の文書・進行中の作業記録がまだありません（資料 ${count} 件）。最初の依頼が新しい製品を作る依頼で、依頼の時の案内に「最初の応答の型」が無い時は、skill を読む前に、言い直し（分かったこと・分からないこと）・3〜5 問・答え方（番号で短く。「分からない」「ほかの人に聞く」も可）だけを書いてターンを終える。1 問目は目的と判断の開いた問いで、選択肢・おすすめ・例文を付けない。2 問目は使う人と場面。範囲（今回やること・やらないこと）も聞く。資料がある時は docs/product/intake/ を先に読む。要件の文書はまだ書かない。依頼の記録（intake create）は人の答えの後に作る。`;
}

// 型を渡す時の入口の推定の行（今の行の代わり。skill を先に読ませない）。
export function firstResponseRouteLine(workloadIds = []) {
  return `作業の入口の推定: define（新しい製品の依頼。skill: define-work は人の答えの後に読む）。${workloadIds.length ? `対象の種類: ${workloadIds.join(", ")}。` : ""}`;
}

// ---- あいさつ・お礼だけの文（型も印も促しも出さない） ----
// 文の全部が、あいさつ・お礼の語と記号・空白だけの時だけ当たる。「こんにちは。在庫のアプリを作りたいです」のように頼みが続く文は当たらない。
// 新しく作る依頼かどうかは、ここでは見ない（言い方の一覧は持たない。意味は AI が読む）。
const GREETING_WORDS = /ありがとうございま(?:した|す)|ありがとう|有難うございま(?:した|す)|有難う|どうも|お(?:疲|つか)れ(?:様|さま)?(?:で(?:した|す))?|こんにち[はわ]|こんばん[はわ]|おはよう(?:ございます)?|(?:初|はじ)めまして|(?:よろ|宜)しく(?:お(?:願|ねが)い(?:いた|致)?します)?|助かりま(?:した|す)|thank\s*you(?:\s+(?:so|very)\s+much)?|thanks|hello|hi(?![a-z])|good\s+(?:morning|afternoon|evening)/giu;
const SMALL_TALK_SCAN = 200;
export function isSmallTalk(prompt) {
  const text = String(prompt ?? "").normalize("NFKC").trim();
  if (Array.from(text).length > SMALL_TALK_SCAN) return false;
  return !/[\p{L}\p{N}]/u.test(text.replace(GREETING_WORDS, " "));
}

// ---- 案件が空かの判定と資料の数え（readdir だけ） ----
const PRODUCT_DOCS = "docs/product";
// 製品の文書の置き場（直下の .md を数える）。standards/ と README.md は生成の直後からあるので数えない。
const DOCUMENT_DIRECTORIES = Object.freeze(["requirements", "requirements/要求", "functions", "ui", "interfaces", "data", "architecture", "plans"]);

async function entries(directory) {
  try { return await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error?.code === "ENOENT") return []; throw error; }
}
async function present(file) {
  try { await access(file); return true; }
  catch (error) { if (error?.code === "ENOENT") return false; throw error; }
}

async function mustBeDirectory(path) {
  let info;
  try { info = await stat(path); }
  catch (error) { if (error?.code === "ENOENT") return; throw error; }
  if (!info.isDirectory()) throw new Error("フォルダーのはずの場所がフォルダーではありません");
}

// 戻り値: { product: false } か { product: true, intakeRecords, productDocs, sessions, materials }。
// - intakeRecords: docs/product/intake/ の直下のフォルダーの数（. で始まる名前を除く）。工程の読み手（project-phase.mjs）が、
//   intake.json の無いフォルダーも依頼のまとまりとして数えるので、同じ数え方にする（工程の行が出る案件に型を渡さない）。
// - productDocs: 製品の文書の置き場の直下の .md の数。
// - sessions: work/sessions/ の直下の .md のファイルの数（進行中かどうかは見ない。進行中かは hook が routeFocus で見る）。
// - materials: 資料の名前（intake/ の直下のファイル。README.md と . で始まる名前を除く）。
// 「無い」（ENOENT）以外の読みの失敗は例外にする（呼ぶ側は型を渡さない）。
export async function firstResponseState(root) {
  if (!await present(join(root, "product.config.json"))) return { product: false };
  const base = join(root, PRODUCT_DOCS);
  // docs・docs/product・work がフォルダーでない時（同じ名前のファイル）は、下の置き場が「無い」に見えて 0 件と数えてしまうので、先に確かめる
  // （フォルダーでなければ例外で、呼ぶ側は型を渡さない。無い時は 0 件のまま）。
  await Promise.all(["docs", PRODUCT_DOCS, "work"].map(name => mustBeDirectory(join(root, name))));
  const [documents, intake, sessions] = await Promise.all([
    Promise.all(DOCUMENT_DIRECTORIES.map(async name => (await entries(join(base, name))).filter(entry => entry.isFile() && /[.]md$/iu.test(entry.name)).length)),
    entries(join(base, "intake")),
    entries(join(root, "work/sessions")),
  ]);
  const isMaterial = entry => entry.isFile() && !entry.name.startsWith(".") && entry.name.toLowerCase() !== "readme.md";
  const materials = intake.filter(isMaterial).map(entry => entry.name);
  return {
    product: true,
    intakeRecords: intake.filter(entry => entry.isDirectory() && !entry.name.startsWith(".")).length,
    productDocs: documents.reduce((sum, count) => sum + count, 0),
    sessions: sessions.filter(entry => entry.isFile() && /[.]md$/iu.test(entry.name)).length,
    materials: materials.sort(),
  };
}
export const projectIsEmpty = state => Boolean(state?.product) && state.intakeRecords === 0 && state.productDocs === 0 && state.sessions === 0;

// 資料の名前の並び。8 件まで・1 件 40 字まで（越えた分は … で切る）。9 件目からは「ほか n 件」。
// 作業記録の抜き書きと同じ無害化: 制御文字・書式の文字・バッククォートを除き、秘密らしい値を伏せ、& < > を置き換える
// （Copilot は出力をタグで包んで届けるので、閉じタグ風の名前で包みを閉じたように見せない）。
const NAME_LIMIT = 40, NAME_COUNT = 8;
function cleanName(name) {
  const flat = redact(String(name ?? "").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/gu, " ")).replace(/\s+/g, " ").trim() || "名前なし";
  const letters = Array.from(flat);
  const cut = letters.length > NAME_LIMIT ? `${letters.slice(0, NAME_LIMIT - 1).join("")}…` : flat;
  return cut.replaceAll("、", ",").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
export function renderMaterialNames(names) {
  const shown = names.slice(0, NAME_COUNT).map(cleanName);
  if (names.length > NAME_COUNT) shown.push(`ほか ${names.length - NAME_COUNT} 件`);
  return shown.join("、");
}

// ---- 型を渡した印（会話の ID ごと。本文なし） ----
export const MARK_DIRECTORY = ".harness/runtime/first-response";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
function conversationId(input) {
  const id = input?.session_id ?? input?.sessionId;
  return typeof id === "string" && SAFE_ID.test(id) ? id : null;
}
const markFile = (root, id) => pathInside(root, `${MARK_DIRECTORY}/${id}.json`);
// 戻り値: 印（schemaVersion 1）| null（印が無い）| { unreadable: true }（印はあるが読めない・版が違う）。
// 読めない印は「型を渡した会話」と見なす（初めてと見なすと、足す形をもう 1 度出してしまう）。型も促しも足さない。
async function readMark(root, id) {
  let raw;
  try { raw = await readFile(markFile(root, id), "utf8"); }
  catch (error) { return error?.code === "ENOENT" ? null : { unreadable: true }; }
  try {
    const value = JSON.parse(raw);
    return value?.schemaVersion === 1 ? value : { unreadable: true };
  } catch { return { unreadable: true }; }
}
async function writeMark(root, id, kind, nudges, observedAt) {
  await atomicWrite(markFile(root, id), `${JSON.stringify({ schemaVersion: 1, conversation: id, kind, nudges, observedAt }, null, 2)}\n`);
}

// 依頼の時の hook（route）から呼ぶ。戻り値: { kind: "template", text } | { kind: "append", text } | { kind: "nudge", text } | { kind: "none" }。
// - template（置き換え）: 言語の行の後ろに text を置く（今の入口の推定・関門の案内・終わりの文の代わり）。
//   案件が空・会話で初めて・止める場面でない・進行中の作業記録が無い、に加えて、振り分けが newProduct かつ id が define の時だけ。
// - append（足す）: 今の文を変えずに、その後ろに text（前置きの 1 文・改行・型）を足す。上の 4 つに当たり、置き換えでない依頼の全部
//   （あいさつ・お礼だけの文と、会話の ID が無い入力を除く）。
// - nudge（促し）: 今の文の後ろに text を 1 行足す。印がある会話の次からの依頼で、依頼の記録・製品の文書・作業記録が 0 件の時（NUDGE_LIMIT 回まで）。
//   型を渡した後に製品の文書か作業記録ができた案件には足さない（空でない案件の案内を変えない）。読めない印の会話にも足さない。
// options: { prompt, state（firstResponseState の戻り値）, focusNone（進行中の作業記録が 0 件で、読みが時間内に済んだ）,
//   selected（resolveRoute の戻り値）, blocked（明示の intent・作業記録の指定・無人の起動。型も促しも足さない）, now }。
// 印の読み書きの失敗は握りつぶす（案内は変えない）。足す時だけは、印を置けなければ足さない（毎回足し続けないため）。
export async function firstResponsePlan(root, input, { prompt, state, focusNone = false, selected = null, blocked = false, now = new Date() } = {}) {
  const none = { kind: "none" };
  if (!state?.product || blocked) return none;
  const id = conversationId(input);
  const mark = id ? await readMark(root, id) : null;
  if (mark) {
    // 同じ会話に型は 1 回だけ。依頼の記録ができていれば印を消し、無ければ促しの 1 行（NUDGE_LIMIT 回まで）。
    if (state.intakeRecords > 0) { try { await unlink(markFile(root, id)); } catch { /* 印の失敗で案内を変えない */ } return none; }
    if (mark.unreadable || state.productDocs > 0 || state.sessions > 0) return none;
    const nudges = Number.isInteger(mark.nudges) && mark.nudges >= 0 ? mark.nudges : 0;
    if (nudges >= NUDGE_LIMIT || isSmallTalk(prompt)) return none;
    try { await writeMark(root, id, mark.kind === "B" ? "B" : "A", nudges + 1, typeof mark.observedAt === "string" ? mark.observedAt : now.toISOString()); } catch { /* 同上 */ }
    return { kind: "nudge", text: FIRST_RESPONSE_NUDGE };
  }
  if (!focusNone || !selected || !projectIsEmpty(state) || isSmallTalk(prompt)) return none;
  const kind = state.materials.length ? "B" : "A";
  const replace = selected.newProduct === true && selected.id === "define";
  const template = options => kind === "B" ? firstResponseTypeB(state.materials.length, renderMaterialNames(state.materials), options) : firstResponseTypeA(options);
  if (replace) {
    if (id) try { await writeMark(root, id, kind, 0, now.toISOString()); } catch { /* 同上 */ }
    return { kind: "template", text: `${firstResponseRouteLine(selected.workload?.selectedIds ?? [])}\n${template({ conditional: false })}` };
  }
  // 足す時は、印を置けない入力（会話の ID が無い・印を書けない）には足さない。
  if (!id) return none;
  try { await writeMark(root, id, kind, 0, now.toISOString()); } catch { return none; }
  return { kind: "append", text: `${FIRST_RESPONSE_PREFACE}\n${template({ conditional: true })}` };
}
