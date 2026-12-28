import { join } from "node:path";
import { exists, optionList, readJson, sha256 } from "./shared.mjs";

// Intent classification is a hint, never an authorization or a semantic parser.
export const NO_UI = /(?:(?:ui|画面|フロントエンド)\s*(?:は|が|を)?\s*(?:不要|なし|無し|作らない)|\b(?:no|without)\s+(?:a\s+)?(?:ui|frontend)\b|api[- ]only)/iu;

export async function loadWorkloads(root) {
  const catalog = await readJson(join(root, "harness/workloads.json"));
  if (catalog.schemaVersion !== 1 || !Array.isArray(catalog.workloads) || !catalog.workloads.length)
    throw new Error("Invalid workload catalog.");
  const ids = new Set(), questions = new Set();
  for (const item of catalog.workloads) {
    if (!/^[a-z][a-z0-9-]*$/.test(item.id) || ids.has(item.id)) throw new Error("Invalid/duplicate workload id.");
    ids.add(item.id);
    for (const field of ["title", "boundary", "verification"])
      if (typeof item[field] !== "string" || !item[field].trim()) throw new Error("Missing workload " + field + ": " + item.id);
    for (const field of ["patterns", "skills", "sources", "questions"])
      if (!Array.isArray(item[field]) || !item[field].length) throw new Error("Missing workload " + field + ": " + item.id);
    if (![null, "app", "api", "analysis", "data-update", "genie", "metric-view", "local-db"].includes(item.scaffold))
      throw new Error("Unsupported scaffold for " + item.id);
    for (const pattern of item.patterns) new RegExp(pattern, "iu");
    for (const skill of item.skills) {
      if (!/^databricks-[a-z0-9-]+$/.test(skill) || !await exists(join(root, "vendor/databricks-skills", skill, "SKILL.md")))
        throw new Error("Missing official skill: " + skill);
    }
    for (const source of item.sources) if (!/^https:\/\/(?:docs\.databricks\.com|github\.com)\//.test(source))
      throw new Error("Invalid workload source: " + item.id);
    for (const question of item.questions) {
      if (!/^Q-\d+$/.test(question.id) || questions.has(question.id) || !question.question || !question.category)
        throw new Error("Invalid/duplicate workload question: " + item.id);
      questions.add(question.id);
    }
  }
  return catalog;
}

export async function resolveWorkloads(root, prompt, options = {}) {
  const catalog = await loadWorkloads(root);
  const explicit = optionList(options.workload);
  const excluded = optionList(options.without);
  const known = new Set(catalog.workloads.map(item => item.id));
  for (const id of [...explicit, ...excluded]) if (!known.has(id)) throw new Error("Unknown workload: " + id + ". Use workload list.");
  if (explicit.some(id => excluded.includes(id))) throw new Error("A workload cannot be both selected and excluded.");
  const text = String(prompt).normalize("NFKC").replace(/\b(?:github\s*copilot|claude\s*code|coding\s*agent)\b/giu, "");
  let selected = explicit.length
    ? catalog.workloads.filter(item => explicit.includes(item.id))
    : catalog.workloads.filter(item => item.patterns.some(pattern => new RegExp(pattern, "iu").test(text)));
  const has = id => selected.some(item => item.id === id);
  if (!explicit.length) {
    // API platform names do not imply a UI. An explicit visible surface does.
    if (NO_UI.test(text) || (has("api") && !/(画面|グラフ|フォーム|ダッシュボード|\b(?:ui|ux|frontend|dashboards?|charts?|forms?)\b)/iu.test(text)))
      selected = selected.filter(item => item.id !== "rich-app");
    if (has("dashboard") && !/(AppKit|カスタム|リッチ|custom)/iu.test(text))
      selected = selected.filter(item => item.id !== "rich-app");
  }
  selected = selected.filter(item => !excluded.includes(item.id));
  const selectedIds = selected.map(item => item.id);
  return {
    schemaVersion: 1, catalogVerifiedAt: catalog.verifiedAt, catalogHash: sha256(JSON.stringify(catalog)),
    mode: explicit.length ? "explicit-selection" : "heuristic-hints",
    selectedIds, excluded, unknown: selected.length === 0,
    needsDiscussion: true, executionAuthorized: false,
    agentPreparation: {
      instruction: '分類は調査の索引です。推奨を確定する前に、選ばれたskill本文と必要な参照資料を読取toolで確認してください。questionsはagentの調査の索引です。資料・許された調べで分かる物はagentが埋め、作る前に人が決める物は落とさず要件の問いにします（軽い物は仮の答え（おすすめ）を置き、重い順に並べ、回を分けて人の負荷を下げます）。新しい製品・新しいまとまりの依頼では、人しか知らないこと（目的・使う人・範囲）を想像で埋めず、まず言い直しと3〜5問を会話に出して止まり、答えを記録し、骨子の1枚で人が合意してから要件の文書を作ります。調査だけなら作業記録や承認は不要です。',
      skillPaths: [...new Set(selected.flatMap(item=>item.skills))].map(skill=>`vendor/databricks-skills/${skill}/SKILL.md`),
      decisionAdapter: 'docs/harness/operations/DATABRICKS_DECISION_ADAPTER.md',
    },
    warnings: [
      "Classification is not approval. Confirm scope and missing components before accepting product intent.",
      ...(NO_UI.test(text) && selectedIds.some(id => ["rich-app", "dashboard"].includes(id))
        ? ["Explicit selection includes UI despite a no-UI hint; resolve this conflict with the user."] : []),
    ],
    workloads: selected,
  };
}

// 新しい製品を作る言い方（new-product の理由の付け方と、承認された要件のある案件での振り分け）。
// 承認された要件の無い案件では、言い方によらず作る系の振り分けを要件定義へ回す（resolveRoute の案件の状態の判定）。
// - アプリ・ツール・システム・仕組み・製品（Web アプリを含む）: 「を」「が」は省いてよい。作りたい・作って（ほしい）・開発／作成／構築したい（して）・
//   新規開発したい・欲しい・「〜の作成をお願い」・「〜をお願いしたい」。名詞と動詞の間の読点は許す（「売上分析アプリ、作ってもらえますか」）。
//   前から修飾する望みの形は「新しく」などを添えた時か「〜がある」の形の時（「新しく作ってほしいアプリ」「作ってほしいアプリがあります」）
// - ダッシュボード: 作りたい・開発／作成／構築したい・欲しいか、新しく・新規に などを添えた時だけ（「ダッシュボード画面を作って」は mock-ui のまま）
// - 画面・ダッシュボード: 新しい・新規の・新しく などで新しく作ると分かる時（既存の製品の「画面を作って」は mock-ui のまま）。新しい と 画面 の間は
//   名詞のつながり（ひらがなは「の」と、接頭の「お」・接尾の「向け」「見える化」だけ）に限る（「新しい列を足した画面」は拾わない）
// - 英語: build / create / make / develop (us・me) a(n)・new … app / application / tool / dashboard / system（間に前置詞を挟まない）
// 「作ってる」「作っている」（作っている途中の話）は拾わない。
// 空白の並びは 1 つの \s* にまとめ、助詞・印はその後ろに置く（長い空白で後戻りが増えないように）。
const PRODUCT_NOUN = "アプリ(?:ケーション)?|ツール|システム|仕組み|製品";
const NOT_PROGRESSIVE = "(?!る|い(?:る|た(?!だ)|ま|て)|た)";
const NEW_VERB = `(?:作|つく)(?:りたい|って${NOT_PROGRESSIVE})|(?:新規|新しく)?(?:開発|作成|構築)(?:したい|して${NOT_PROGRESSIVE})|欲しい|ほしい`;
const WANT_VERB = "(?:作|つく)りたい|(?:新規|新しく)?(?:開発|作成|構築)したい|欲しい|ほしい";
const NEW_MARK = "(?:新しく|新規に?|一から|ゼロから)";
// 名詞のつながり（ひらがなは「の」「お」と「向け」「見える化」「問い合わせ」だけ。助詞・活用語尾で節が切れたら続かない）。
const NOUN_RUN = "(?:[^、。\\n\\u3041-\\u3096]|の|お|向け|見える化|問い合わせ)";
// 作る物の名詞の後ろの「を」「が」と読点（どれも省いてよい。「売上分析アプリ、作って」「ツールを、新しく作りたい」）。
// 空白は名詞の直後の 1 つの \s* と、助詞・読点の直後でだけ読む（どの部分も空白でない字で始まるので、空白の分け方は 1 通り）。
const PARTICLE = "(?:(?:を|が)\\s*)?(?:[、，,]\\s*)?";
// 望みの形で作る物を前から修飾する言い方（「新しく作ってほしいアプリ」「作ってほしいアプリがあります」）。
const WANT_MODIFIER = "(?:作|つく)(?:って\\s*(?:ほしい|欲しい|もらいたい)|りたい)";
// 英語の作る物の目的語（build / create / make / develop の後ろ。間に前置詞を挟まない）。
const EN_PRODUCT_OBJECT = "(?:(?:us|me)\\s+)?(?:a|an|new)\\s+(?:(?!(?:in|on|to|for|of|from|with|into|at|the|and|or)\\b)[\\w-]+\\s+){0,5}?(?:apps?|applications?|tools?|dashboards?|systems?)\\b";
const NEW_PRODUCT = Object.freeze([
  new RegExp(`(?:${PRODUCT_NOUN})\\s*${PARTICLE}(?:${NEW_MARK}\\s*)?(?:${NEW_VERB})`, "u"),
  new RegExp(`(?:${PRODUCT_NOUN}|ダッシュボード)\\s*(?:の\\s*)?(?:新規)?(?:作成|開発|構築)\\s*(?:を\\s*)?(?:お願い|依頼|頼)`, "u"),
  new RegExp(`ダッシュボード\\s*${PARTICLE}(?:${NEW_MARK}\\s*(?:${NEW_VERB})|(?:${WANT_VERB}))`, "u"),
  new RegExp(`(?:新しい|新規の?|新しく|新規に|一から|ゼロから)${NOUN_RUN}{0,20}(?:ダッシュボード|画面)\\s*${PARTICLE}(?:${NEW_VERB})`, "u"),
  new RegExp(`画面\\s*${PARTICLE}${NEW_MARK}\\s*(?:${NEW_VERB})`, "u"),
  // 「新しく作ってほしいアプリ」（新しく などを添えた時）と、「作ってほしいアプリがあります」（ある の形の時）。
  new RegExp(`${NEW_MARK}\\s*${WANT_MODIFIER}\\s*(?:${PRODUCT_NOUN}|ダッシュボード)`, "u"),
  new RegExp(`${WANT_MODIFIER}\\s*(?:${PRODUCT_NOUN})\\s*(?:が|も)\\s*あ(?:る|り)`, "u"),
  // 作る物を望みの形で頼む言い方（「売上のアプリをお願いしたい」「ツールを頼みたい」）。「アプリをお願いします」は配備などの依頼にも使うので拾わない。
  new RegExp(`(?:${PRODUCT_NOUN})\\s*${PARTICLE}(?:(?:お願い|依頼)したい|頼みたい)`, "u"),
  new RegExp(`\\b(?:build|create|make|develop)\\s+${EN_PRODUCT_OBJECT}`, "iu"),
]);
// 英語で直す動詞の節の後ろに、作る動詞で始まる節（", so build a new app"「…, then create a new tool」）がある時は、文の主の動詞は
// 後ろの作る動詞なので、英語の直す動詞の形では外さない。
const EN_BUILD_CLAUSE = new RegExp(`(?:[,;]|\\b(?:so|then)\\b)\\s*(?:(?:so|then|and)\\s+)?(?:please\\s+)?(?:build|create|make|develop)\\s+${EN_PRODUCT_OBJECT}`, "iu");
// 外す言い方: 直す動詞が作る物を直接受ける時と、作る語の後の直す動詞の時だけ（業務の語の「価格変更の申請」「システム変更を申請する」
// 「伝票の修正」や、既存のデータ源を使う依頼「既存の基幹システムのデータの分析アプリ」は外さない）。
// - 作る物を直す（「アプリを修正したい」「ツールの改修をお願い」「システムを直して」）。修正・変更・改修・改善は、後ろが する の形か
//   「をお願い」「を頼む」の時だけ直す語と見る（「変更を申請」「修正を管理」は業務の語）
// - 作る語の後の直す動詞（「作り直して」「作って直して」。「作って直接」「作って直販」は外さない）
// - 英語: 文の主の動詞が fix / modify / change / update / edit / refactor か、make / do a (small) change の形（build・create の後ろの
//   to 不定詞の中の update・edit・make changes は外さない。「Update:」のような見出しの語と、後ろに作る動詞で始まる節（EN_BUILD_CLAUSE）が
//   ある時も外さない）
// ハーネス本体の依頼（improve-harness・update-harness）は依頼文のどこにあっても外す。
const TARGET_NOUN = `${PRODUCT_NOUN}|ダッシュボード|画面`;
const FIX_VERB = "(?:修正|変更|改修|改善)(?=(?:し|す|さ|せ)|\\s*を\\s*(?:お願い|頼)|\\s*$|[。、])|直(?:し|す|さ|せ)";
const EN_LEAD = "(?:^|[.!?])\\s*(?:(?:please|kindly)\\s+|(?:can|could|would)\\s+you\\s+(?:please\\s+)?|(?:i|we)\\s+(?:want|need|would\\s+like)\\s+to\\s+)?";
const EN_FIX = new RegExp(`${EN_LEAD}(?:(?:fix|modify|change|update|edit|refactor)\\b(?![ \\t]*:)|(?:make|do)\\s+(?:an?\\s+)?(?:(?:small|minor|quick|few)\\s+)?(?:change|fix|update|edit|modification)s?\\b)`, "iu");
const NOT_NEW_PRODUCT = Object.freeze([
  new RegExp(`(?:${TARGET_NOUN})\\s*(?:(?:を|の)\\s*)?(?:${FIX_VERB})`, "u"),
  /(?:作|つく)り\s*直|(?:作|つく)って\s*直(?:し|す|さ|せ)/u,
  EN_FIX,
  /ハーネス|[.]?harness/iu,
]);
const excludedFromNewProduct = (prompt) => NOT_NEW_PRODUCT.some(pattern => pattern.test(prompt) && !(pattern === EN_FIX && EN_BUILD_CLAUSE.test(prompt)));
// 作る系の振り分け（言い方の点数で選ぶ物）。承認された要件の無い案件では、言い方によらず要件定義へ回す。
const BUILD_LIKE_ROUTES = new Set(["build", "mock-ui"]);

export async function resolveRoute(root, prompt, options = {}) {
  const router = await readJson(join(root, "harness/router.json"));
  const workload = await resolveWorkloads(root, prompt, options);
  const explicit = options.intent;
  if (explicit && !router.routes.some(item => item.id === explicit)) throw new Error("Unknown --intent.");
  const defineOnly = /(?:要件.{0,15}(?:議論|ディスカッション|相談|から|定義)|まず.{0,15}(?:要件|相談|設計)|実装.{0,5}(?:しない|不要)|requirements?\s*(?:discussion|first)|discuss\s+(?:the\s+)?requirements)/iu.test(prompt);
  const newProduct = NEW_PRODUCT.some(pattern => pattern.test(prompt)) && !excludedFromNewProduct(prompt);
  const ranked = router.routes.map(item => ({
    ...item, score: item.patterns.reduce((score, pattern) => score + (new RegExp(pattern, "iu").test(prompt) ? 1 : 0), 0),
  })).filter(item => item.id !== "mock-ui" || workload.selectedIds.some(id => ["rich-app", "dashboard"].includes(id)))
    .sort((a, b) => b.score - a.score || a.priority - b.priority);
  const matched = ranked[0]?.score ? ranked[0].id : null;
  let id = explicit || (defineOnly || newProduct ? "define" : (matched ?? router.defaultRoute));
  // 言い方で選んだ id（案件の状態で回す前）。hook は、実装の依頼を要件定義へ回した時も、実装の依頼としての止めの文と案内を付けるのに使う。
  const heuristicId = id;
  // 手がかりの無い短い続きの依頼（「続けて」「もう少し広く」）を、要件定義からのやり直しと誤解させない。
  let reason = explicit ? "explicit-intent" : defineOnly ? "discussion-first" : newProduct ? "new-product" : matched ? "keyword-hint" : "no-keyword-default";
  // 案件の状態: 承認された要件がまだ無い案件では、言い方で選んだ作る系の振り分け（build・mock-ui）を要件定義へ回す。
  // 案件でない根（product.config.json の無い開発元）・明示の intent・ハーネスの語のある依頼は今までどおり。読めない・上限の時間を
  // 過ぎた時は要件定義の側。上限は options.approvalDeadlineMs（既定は project-phase.mjs の APPROVED_STATE_DEADLINE_MS）。
  if (!explicit && BUILD_LIKE_ROUTES.has(id) && !/ハーネス|[.]?harness/iu.test(prompt)) {
    // 工程の読み手が読み込めない・壊れている時も、案件なら「無い」側（要件定義）に倒す（振り分けそのものは止めない）。
    const state = await import("./project-phase.mjs")
      .then(module => module.approvedRequirementState(root, options.approvalDeadlineMs === undefined ? {} : { deadlineMs: options.approvalDeadlineMs }))
      .catch(async () => ({ product: await exists(join(root, "product.config.json")).catch(() => false), approved: false }));
    if (state.product && !state.approved) { id = "define"; reason = "no-approved-requirements"; }
  }
  const route = router.routes.find(item => item.id === id);
  const heuristicSkill = router.routes.find(item => item.id === heuristicId)?.skill ?? null;
  // newProduct: 新しい製品を作る言い方に当たったか（reason が discussion-first の時も返す。hook の「最初の応答の型」が使う。振り分けの判定は変えない）。
  return { ...route, workload, reason, heuristicId, heuristicSkill, newProduct };
}
