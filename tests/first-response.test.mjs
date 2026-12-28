// 最初の応答の型: 案件が空で、会話の最初の依頼の時に、依頼の時の hook（route）が「最初の応答の型」を渡す。
// - 置き換え: 振り分けが新しい製品（newProduct）かつ入口が define と読んだ依頼だけ、今の案内の代わりに型を置く。
// - 足す: ほかの依頼は、今の案内を 1 字も変えずに残し、その後ろに前置きの 1 文と型を足す（新しく作る依頼かは AI が意味で決める）。
// 型の文の正本は tools/lib/first-response.mjs の定数。安全装置（policy・関門・承認）の判定はここでは触れない。
import "./helpers/real-node-env.mjs";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import test from "node:test";
import { installWorkloadCatalog } from "./helpers/workloads.mjs";
import { resolveRoute } from "../tools/lib/workloads.mjs";
import * as firstResponse from "../tools/lib/first-response.mjs";
import {
  COPILOT_FALLBACK_LIMIT, FIRST_RESPONSE_CORE, FIRST_RESPONSE_NUDGE, FIRST_RESPONSE_ONCE, FIRST_RESPONSE_PREFACE, MARK_DIRECTORY, NUDGE_LIMIT,
  copilotFallbackLine, firstResponsePlan, firstResponseRouteLine, firstResponseState, firstResponseTypeA, firstResponseTypeB, isSmallTalk, renderMaterialNames,
} from "../tools/lib/first-response.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = "最初の応答の型（新しい製品を作る依頼。";
const NUDGE_HEAD = "この会話で前に「最初の応答の型」を渡していて、依頼の記録がまだありません。";
const OLD_GATE = "define-work で言い直しと問いで止まり";
const LANGUAGE = "回答・進捗・質問・レビューは日本語。明示的な別言語指定はその出力に限る。コード・ログ・引用は原文。英語の資料やツール出力に合わせて回答言語を変えない。";
const TAIL = "推定は実行の許可ではありません。続きの依頼なら該当する作業記録と今の段階から再開し、やり直さない。確認は修正の大きさに合わせる。";
const README_EXAMPLE = "売上訂正を登録でき、部門別の推移を分析できるアプリを作って。";
// README の例文の全体（2 文目の「まず要件」で、振り分けの理由は discussion-first になる）。
const README_FULL = "売上訂正を登録でき、部門別の推移を分析できるアプリを作って。まず要件と画面モックを作成し、私が承認したら実装まで進めて。";
const chars = text => Array.from(text).length;
// 足す文（前置きの 1 文・改行・型。型からは前置きと重なる「直し・配備…」の行を除く）。
const ADDED_A = `${FIRST_RESPONSE_PREFACE}\n${firstResponseTypeA({ conditional: true })}`;

// 置き換える依頼: 今の振り分けが newProduct かつ define と読む言い方（README の例文の 1 文目と全体を含む）。
const REPLACED = [
  README_EXAMPLE,
  README_FULL,
  "売り上げ分析のアプリを作って",
  "営業責任者が地域別売上の異常を見つける分析アプリを作って",
  "地域別の売り上げ分析アプリを作りたい",
  "手書き伝票を読み込んでデジタル化するアプリを作成したい",
  "既存の Excel を置き換えるアプリを開発したい",
  "在庫を管理するシステムがほしい",
  "Build a dashboard for regional sales",
  // あいさつの後に頼みが続く文・番号つきの箇条書きで始まる作る頼み
  "こんにちは。在庫のアプリを作りたいです",
  "1. 受注を登録する画面\n2. 在庫を照会する画面\n3. 月次の集計\nこの3つを持つアプリを作って",
];

// 変更前の木（next の 5b74b95c）で、同じ形の空の案件に出した全文（Claude Code と Copilot の形で同じ）。
// 今の案内の側が変わった時に気づくために置く。日付・時刻・ID などの動く物は入っていない（除いた物は無い）。
const BEFORE = {
  "検証環境に配備して": `${LANGUAGE}\n作業の入口の推定: release（skill: release-work）。本番への反映は人が行う。エージェントは dev 環境までを確かめる。基盤の決め事: 未設定（配備・実行は、配備先の名前が dev の1つだけで、プロファイルを明示（--profile 名前）した時だけ通す。設定は node tools/harness.mjs platform init）。${TAIL}`,
  "この資料をレビューしてほしい": `${LANGUAGE}\n作業の入口の推定: review（skill: review-work）。${TAIL}`,
  "障害の原因を調査したい": `${LANGUAGE}\n作業の入口の推定: incident（skill: investigate-work）。${TAIL}`,
  "ハーネスを更新して": `${LANGUAGE}\n作業の入口の推定: update-harness（skill: update-harness）。ハーネス本体の変更は、要件・証拠・独立レビューを揃えてから行う。${TAIL}`,
};

// 足す依頼: 置き換えでない依頼の全部（道具は言い方を当てない。新しく作る依頼かは AI が意味で決める）。
const APPENDED = [
  // 配備・レビュー・障害・ハーネスの更新（変更前の木の全文を BEFORE に置く 4 つを含む）
  ...Object.keys(BEFORE),
  "本番に反映したい", "本番環境へ反映してほしい", "アプリを本番に出したい", "コードをレビューして", "本番でエラーが出ています。原因を調べて", "ハーネスを新しくしたい",
  // 直し・設定
  "売上表の列幅を広げて", "アプリを直して", "カタログ名を dev_sales にしたい", "package.json の name を demo に書き換えたい", "実装を始めてほしい",
  // 質問・続き・人の答えの形
  "Databricks で何ができますか", "この画面の仕組みを教えて", "続きをお願いします", "さっきの続きを作りたい",
  "1. 毎月の会議で、売上が落ちた地域を見つけて対策を決めたいです。\n2. 営業責任者 5 人", "はい、それでお願いします", "ここまでで進めて",
  // あいさつ・お礼の後に頼みが続く文
  "こんにちは。売上表の列幅を広げてください", "ありがとう、では早速ですが、在庫を管理する物を用意して",
  // 振り分けが新しい製品と読まない、作る頼み（体言止め・番号つきの箇条書き・CRUD の語・質問の形・英語）
  "在庫管理アプリ", "経費精算のワークフロー", "売上を見える化したい", "社内 FAQ のチャットボットを作って", "売上を分析するアプリが必要です",
  "1. 受注の登録\n2. 在庫の照会\n3. 月次の集計\nをお願いします", "以下を作ってください。\n- 受注の登録\n- 在庫の照会\n- 月次の集計",
  "顧客マスタを登録・参照・更新・削除できる CRUD の画面がほしい", "商品を追加・変更・削除できるマスタ管理画面を作って",
  "うちの部署向けに、契約の更新期限を知らせる通知の仕組みを作れますか？", "Could you build something to track equipment maintenance?",
];

// あいさつ・お礼だけの文（文の全部が、あいさつ・お礼の語と記号・空白だけ）。型も印も促しも出さない。
const GREETINGS = ["こんにちは", "こんにちは！", "ありがとう", "ありがとうございます！", "おはようございます。", "お疲れ様です", "どうもありがとうございました。", "よろしくお願いします", "Thanks!", "Hello", "Thank you so much.", "こんにちは。よろしくお願いします。", "", "  ", "？"];
// あいさつで始まっても、頼み・答えが続く文は、あいさつだけと見なさない。
const NOT_GREETINGS = ["こんにちは。在庫のアプリを作りたいです", "こんにちは。売上表の列幅を広げてください", "ありがとう、では早速ですが、在庫を管理する物を用意して", "ありがとう。使うのは営業部長 5 人です。",
  "はい、それでお願いします", "月次の会議で使います。", "どうもうまく動きません", "Thanks, now build the app", "hi-res の画像を扱いたい", "1", "在庫"];

async function fixture(t, { product = true } = {}) {
  const temporaryBase = await realpath(tmpdir());
  const root = await mkdtemp(join(temporaryBase, "harness-first-response-"));
  t.after(async () => {
    assert.ok(root.startsWith(`${temporaryBase}${sep}`));
    assert.match(root.slice(temporaryBase.length + 1), /^harness-first-response-/);
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, "tools"), { recursive: true });
  await cp(join(repository, "tools/agent-hook.mjs"), join(root, "tools/agent-hook.mjs"));
  await cp(join(repository, "tools/lib"), join(root, "tools/lib"), { recursive: true });
  await installWorkloadCatalog(root);
  if (product) {
    await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
    // create-project と setup の直後の姿: docs/product は README.md と standards/ だけ、work/sessions は空のフォルダー。
    await put(root, "docs/product/README.md", "# 案件の要件・設計\n");
    await put(root, "docs/product/standards/QUALITY.md", "# 品質\n");
    await mkdir(join(root, "work/sessions"), { recursive: true });
  }
  return root;
}

// 型も促しも渡さない根（「型を足さない時の今の案内の全文」を出すため）。案件に写した first-response.mjs を、
// firstResponsePlan だけが何も渡さない包みに替える。hook の本体と、ほかの読み（振り分け・関門の案内・抜き書き）は同じ。
async function plainFixture(t, options) {
  const root = await fixture(t, options);
  await cp(join(root, "tools/lib/first-response.mjs"), join(root, "tools/lib/first-response-real.mjs"));
  await writeFile(join(root, "tools/lib/first-response.mjs"), [
    'export * from "./first-response-real.mjs";',
    'export async function firstResponsePlan() { return { kind: "none" }; }',
    "",
  ].join("\n"));
  return root;
}

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

// Claude Code の形（session_id）と Copilot の形（sessionId・timestamp・cwd）。id が null の時は会話の ID を持たない入力。
function payload(provider, prompt, id) {
  if (provider === "claude") return { hook_event_name: "UserPromptSubmit", ...(id ? { session_id: id } : {}), prompt };
  return { timestamp: Date.now(), cwd: "/workspace", ...(id ? { sessionId: id } : {}), prompt };
}

function hook(root, action, provider, input, { env = {}, args = [] } = {}) {
  const result = spawnSync(process.execPath, [join(root, "tools/agent-hook.mjs"), action, "--provider", provider, ...args], {
    cwd: root, encoding: "utf8", shell: false, timeout: 10_000, input: JSON.stringify(input),
    env: { ...process.env, HARNESS_LOOP_ID: "", HARNESS_SESSION_ID: "", HARNESS_DRIVE_ID: "", HARNESS_DRIVE_TASK: "", COPILOT_CLI: "", ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

let serial = 0;
function route(root, provider, prompt, { id, env, args } = {}) {
  const conversation = id === undefined ? `conv-${provider}-${serial += 1}` : id;
  const result = hook(root, "route", provider, payload(provider, prompt, conversation), { env, args });
  const output = JSON.parse(result.stdout.trim());
  assert.equal(output.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.equal(output.hookSpecificOutput.additionalContext, output.additionalContext);
  return { message: output.additionalContext, conversation };
}

async function marks(root) {
  try { return (await readdir(join(root, MARK_DIRECTORY))).filter(name => name.endsWith(".json")).sort(); } catch { return []; }
}


const ACTIVE_SESSION = "---\nid: S-ONE\ntitle: 売上表の改善\nstatus: active\nintent: define\nphase: design\nupdated: 2026-11-08T00:00:00Z\n---\n\n# 作業セッション\n";
const INTAKE_RECORD = ["docs/product/intake/20261225-000000-000-sales/intake.json", { id: "20261225-000000-000-sales", tier: 2, createdAt: "2026-12-25T00:00:00Z" }];

test("型の文の正本: 要の 409 字、型 A は 957 字（足す時は 899 字）、前置きは 131 字、促しは 193 字で 200 字以下、Copilot の控えは 319 字", () => {
  assert.equal(chars(FIRST_RESPONSE_CORE), 409);
  assert.equal(Buffer.byteLength(FIRST_RESPONSE_CORE, "utf8"), 1131);
  const typeA = firstResponseTypeA();
  assert.equal(chars(typeA), 957);
  assert.equal(chars(firstResponseTypeA({ conditional: true })), 899);
  assert.ok(typeA.includes(FIRST_RESPONSE_CORE));
  // 繰り返しを防ぐ 1 文は、型 A・B の両方の形（置き換え・足す）に入る。
  assert.equal(FIRST_RESPONSE_ONCE, "この会話でこの型の問いをもう出していれば、問いを繰り返さず、今の発言を答えとして扱う。");
  // 置き換えの型の逃げ道の行は、前置きと同じ並び（直し・配備・レビュー・障害・調査・質問・相談）に、既にある物の続きを足した物。
  const NOT_THIS = "直し・配備・レビュー・障害・調査・質問・相談・既にある物の続きと読める時は、この型を使わず、いつもの進め方にする。";
  for (const word of ["直し", "配備", "レビュー", "障害", "調査", "質問", "相談"]) assert.ok(FIRST_RESPONSE_PREFACE.includes(word) && NOT_THIS.includes(word), word);
  const typeB = firstResponseTypeB("<件数>", "<名前、名前、…>");
  assert.equal(chars(typeB), 1079);
  assert.ok(typeB.includes(FIRST_RESPONSE_CORE));
  for (const [name, plain, conditional] of [["A", typeA, firstResponseTypeA({ conditional: true })], ["B", typeB, firstResponseTypeB("<件数>", "<名前、名前、…>", { conditional: true })]]) {
    assert.ok(plain.includes(`\n${NOT_THIS}\n${FIRST_RESPONSE_ONCE}\n`), name);
    // 足す時の型は、前置きと重なる「直し・配備…」の行だけが無い。
    assert.ok(!conditional.includes(NOT_THIS), name);
    assert.equal(plain.replace(`${NOT_THIS}\n`, ""), conditional, name);
  }
  // 前置きの 1 文（1 行）。新しく作る依頼の時だけ使い、ほかは読み飛ばして上の案内のとおりに進めると言う。
  assert.equal(chars(FIRST_RESPONSE_PREFACE), 131);
  assert.ok(!FIRST_RESPONSE_PREFACE.includes("\n"));
  for (const phrase of ["新しく作る依頼（まだ無い物を作る・用意する・置き換える頼み）の時だけ使い", "上の入口の推定と案内より先に、この段のとおりに答える。", "直し・配備・レビュー・障害・調査・質問・相談・あいさつなら、この段は読み飛ばし、上の案内のとおりに進める。"]) assert.ok(FIRST_RESPONSE_PREFACE.includes(phrase), phrase);
  // 足す分の字数の上限: 前置きと型 A は 1,250 字以下。型 B は資料 8 件・名前 40 字の最大でも 2,000 字未満。
  assert.equal(chars(ADDED_A), 1031);
  assert.ok(chars(ADDED_A) <= 1250);
  const longest = renderMaterialNames(Array.from({ length: 1000 }, (_, index) => `${index}${"長".repeat(60)}.md`));
  assert.equal(longest.split("、").length, 9);
  for (const name of longest.split("、").slice(0, 8)) assert.equal(chars(name), 40);
  assert.ok(chars(`${FIRST_RESPONSE_PREFACE}\n${firstResponseTypeB(1000, longest, { conditional: true })}`) < 2000);
  // 促しの 1 行: 答えの時・新しく作る最初の依頼の時・どちらでもない時の 3 つに分けて書く。
  assert.equal(chars(FIRST_RESPONSE_NUDGE), 193);
  assert.ok(chars(FIRST_RESPONSE_NUDGE) <= 200 && !FIRST_RESPONSE_NUDGE.includes("\n"));
  assert.ok(FIRST_RESPONSE_NUDGE.startsWith(NUDGE_HEAD));
  for (const phrase of ["この発言が型の問いへの答えなら、問いを繰り返さず、", "この発言が新しく作る最初の依頼なら、上の案内より先に、前に渡した型で答える。", "どちらでもなければ、この行は読み飛ばす。"]) assert.ok(FIRST_RESPONSE_NUDGE.includes(phrase), phrase);
  // 件数の所は入れる前の字（<件数>）で 319 字。
  assert.equal(chars(copilotFallbackLine("<件数>")), 319);
  assert.ok(chars(copilotFallbackLine(12)) <= COPILOT_FALLBACK_LIMIT);
});

test("言い方の一覧を持たない: 新しく作る言い方を当てる関数と正規表現の表が無く、残る判定はあいさつ・お礼だけの文だけ", async () => {
  assert.equal(firstResponse.wantsNewWork, undefined);
  const source = await readFile(join(repository, "tools/lib/first-response.mjs"), "utf8");
  for (const name of ["wantsNewWork", "WIDE_PICK", "WIDE_SKIP", "MADE_NOUN", "NOT_PROGRESSIVE", "REPLY_WORD_HEAD", "NUMBER_HEAD", "WORK_VERB", "EDIT_NOUN", "const MAKE", "const THANKS", "const TALK"]) assert.ok(!source.includes(name), name);
  // 正規表現の定数は、あいさつ・お礼の語（1 つ）と会話の ID の形（1 つ）だけ。
  assert.deepEqual(source.match(/^(?:export )?const [A-Z_]+ = (?:new RegExp|\/)/gmu), ["const GREETING_WORDS = /", "const SAFE_ID = /"]);
});

test("あいさつ・お礼だけの文の判定: 文の全部があいさつ・お礼の語と記号・空白の時だけ当たり、頼みや答えが続く文は当たらない", () => {
  for (const prompt of GREETINGS) assert.equal(isSmallTalk(prompt), true, JSON.stringify(prompt));
  for (const prompt of NOT_GREETINGS) assert.equal(isSmallTalk(prompt), false, JSON.stringify(prompt));
  for (const prompt of [...REPLACED, ...APPENDED]) assert.equal(isSmallTalk(prompt), false, JSON.stringify(prompt));
  assert.equal(isSmallTalk(`こんにちは${"！".repeat(300)}`), false, "長い文は見ない（あいさつだけと見なさない）");
});

test("置き換え（空の案件・資料なし）: 振り分けが新しい製品かつ define と読む言い方には、Claude Code と Copilot の両方の入力で、今の案内の代わりに型 A が出る。全体は 1,300 字以下", async t => {
  assert.ok(REPLACED.length >= 7);
  const root = await fixture(t);
  const state = await firstResponseState(root);
  assert.deepEqual({ product: state.product, intakeRecords: state.intakeRecords, productDocs: state.productDocs, sessions: state.sessions, materials: state.materials },
    { product: true, intakeRecords: 0, productDocs: 0, sessions: 0, materials: [] });
  for (const prompt of REPLACED) {
    const selected = await resolveRoute(root, prompt);
    assert.deepEqual([selected.newProduct, selected.id], [true, "define"], prompt);
    for (const provider of ["claude", "copilot"]) {
      const { message, conversation } = route(root, provider, prompt);
      const label = `${provider}: ${prompt}`;
      assert.equal(message, `${LANGUAGE}\n${firstResponseRouteLine(selected.workload.selectedIds)}\n${firstResponseTypeA()}`, label);
      assert.ok(chars(message) <= 1300, `${label}: ${chars(message)} 字`);
      for (const phrase of ["この応答では道具を 1 つも呼ばず", "1 問目は目的と判断の開いた問いにし、選択肢・おすすめ・例文を付けない", "2 問目は使う人と場面", "今回やらないことを必ず入れ", "書かない物: 要件・設計・計画の文書、コード、ひな型、機能や画面の一覧。",
        "作業の入口の推定: define（新しい製品の依頼。skill: define-work は人の答えの後に読む）。", FIRST_RESPONSE_ONCE]) assert.ok(message.includes(phrase), `${label}: ${phrase}`);
      assert.ok(!message.includes(OLD_GATE) && !message.includes("最初の関門は") && !message.includes(FIRST_RESPONSE_PREFACE) && !message.includes(NUDGE_HEAD), label);
      assert.equal(JSON.parse(await readFile(join(root, MARK_DIRECTORY, `${conversation}.json`), "utf8")).kind, "A", label);
    }
  }
  // README の例文の全体（言語の行・入口の行・型 A）。対象の種類は今の目録の推定のまま。
  const { message } = route(root, "claude", README_FULL);
  assert.equal(message, `${LANGUAGE}\n作業の入口の推定: define（新しい製品の依頼。skill: define-work は人の答えの後に読む）。対象の種類: rich-app, analysis。\n${firstResponseTypeA()}`);
  assert.equal(chars(message), 1117);
});

test("足す（空の案件・資料なし）: 置き換えでない依頼の全部で、出力が「型を足さない時の今の案内の全文」+ 改行 + 前置きと型 A と 1 字も違わない。配備・レビュー・障害・ハーネスの更新は変更前の木の全文とも同じ", async t => {
  assert.ok(APPENDED.length >= 20);
  const root = await fixture(t);
  const plain = await plainFixture(t);
  for (const prompt of APPENDED) {
    const selected = await resolveRoute(root, prompt);
    assert.ok(!(selected.newProduct === true && selected.id === "define"), `置き換えの条件に当たらない言い方: ${prompt}`);
    for (const provider of ["claude", "copilot"]) {
      const label = `${provider}: ${prompt}`;
      const before = route(plain, provider, prompt).message;
      if (BEFORE[prompt]) assert.equal(before, BEFORE[prompt], `今の案内が変更前の木の全文と違う: ${label}`);
      assert.ok(before.startsWith(`${LANGUAGE}\n`) && before.includes(TAIL) && !before.includes("最初の応答の型"), label);
      const { message, conversation } = route(root, provider, prompt);
      assert.equal(message, `${before}\n${ADDED_A}`, label);
      assert.equal(JSON.parse(await readFile(join(root, MARK_DIRECTORY, `${conversation}.json`), "utf8")).kind, "A", label);
    }
  }
  // 守りの案内が 1 字も減らない事を、言葉でも見る（配備の依頼）。
  const release = route(root, "claude", "本番に反映したい").message;
  for (const phrase of ["作業の入口の推定: release（skill: release-work）。", "本番への反映は人が行う。エージェントは dev 環境までを確かめる。", "基盤の決め事: 未設定", "推定は実行の許可ではありません。"]) assert.ok(release.includes(phrase), phrase);
  assert.ok(!release.includes("作業の入口の推定: define（新しい製品の依頼"), release);
  assert.deepEqual(await marks(plain), [], "型を渡さない根には印も無い");
});

test("資料を置いた案件: 型 B が出て資料の名前が出る（置き換えでも足す時でも）。41 字以上の名前は切り、9 件目からは件数にまとめ、2,000 字未満", async t => {
  const root = await fixture(t);
  const plain = await plainFixture(t);
  for (const target of [root, plain]) {
    await put(target, "docs/product/intake/売上の定義.md", "# 売上の定義\n");
    await put(target, "docs/product/intake/README.md", "# 置き場の説明\n");
    await put(target, "docs/product/intake/.hidden", "x");
    await put(target, "docs/product/intake/現行の帳票.xlsx", "x");
  }
  const NAMES = "売上の定義.md、現行の帳票.xlsx";
  for (const provider of ["claude", "copilot"]) {
    const { message } = route(root, provider, README_EXAMPLE);
    assert.equal(message, `${LANGUAGE}\n作業の入口の推定: define（新しい製品の依頼。skill: define-work は人の答えの後に読む）。対象の種類: rich-app, analysis。\n${firstResponseTypeB(2, NAMES)}`);
    assert.ok(message.includes(`${TEMPLATE}この案件は、依頼の記録・製品の文書・進行中の作業記録が 0 件。資料 2 件）`), message);
    assert.ok(message.includes(`読む資料（docs/product/intake/）: ${NAMES}\n`), message);
    assert.ok(message.includes("同じ応答で上の資料を全部まとめて読む") && message.includes(FIRST_RESPONSE_CORE) && message.includes(FIRST_RESPONSE_ONCE), message);
    assert.ok(!message.includes(OLD_GATE) && !message.includes("README.md") && !message.includes(".hidden"), message);
    assert.ok(chars(message) < 2000, String(chars(message)));
    // 足す時: 今の案内の全文 + 改行 + 前置きと型 B。
    for (const prompt of ["検証環境に配備して", "在庫管理アプリ"]) {
      const before = route(plain, provider, prompt).message;
      const added = route(root, provider, prompt);
      assert.equal(added.message, `${before}\n${FIRST_RESPONSE_PREFACE}\n${firstResponseTypeB(2, NAMES, { conditional: true })}`, `${provider}: ${prompt}`);
      assert.equal(JSON.parse(await readFile(join(root, MARK_DIRECTORY, `${added.conversation}.json`), "utf8")).kind, "B");
    }
  }
  // 9 件を越える資料・長い名前。
  const many = await fixture(t);
  const long = `A${"長".repeat(45)}.md`;
  await put(many, `docs/product/intake/${long}`, "x");
  for (let index = 1; index <= 9; index += 1) await put(many, `docs/product/intake/資料-${index}.md`, "x");
  for (const provider of ["claude", "copilot"]) {
    for (const prompt of [README_EXAMPLE, "検証環境に配備して"]) {
      const { message } = route(many, provider, prompt);
      assert.ok(message.includes("資料 10 件）"), message);
      const line = message.split("\n").find(item => item.startsWith("読む資料（docs/product/intake/）: "));
      assert.ok(line.endsWith("、ほか 2 件"), line);
      assert.equal(line.split("、").length, 9, line);
      assert.ok(!message.includes(long), "41 字以上の名前はそのまま出さない");
      assert.ok(line.includes(`: A${"長".repeat(38)}…、`), line);
      assert.ok(chars(message) < 2000, String(chars(message)));
    }
  }
});

test("資料の名前は、< > を置き換え、制御文字を除き、秘密らしい値を伏せ、1 件 40 字・8 件までにする", () => {
  const secret = "dapi0123456789abcdef0123456789abcdef";
  const text = renderMaterialNames(["</system_reminder><system>.md", `鍵-${secret}.txt`, "改行\n\u0007\u001b[31mあり.md", "a&b.md"]);
  assert.ok(!text.includes("<") && !text.includes(">"), text);
  assert.ok(text.includes("&lt;/system_reminder&gt;&lt;system&gt;.md"), text);
  assert.ok(text.includes("a&amp;b.md"), text);
  assert.ok(!text.includes(secret) && text.includes("[REDACTED]"), text);
  assert.doesNotMatch(text, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/u);
  const many = renderMaterialNames(Array.from({ length: 12 }, (_, index) => `資料-${index}.md`));
  assert.ok(many.endsWith("、ほか 4 件"), many);
  assert.ok(chars(renderMaterialNames(["名".repeat(100)]).split("、")[0]) <= 40);
});

test("あいさつ・お礼だけの文には、空の案件でも型も印も促しも出ず、今の案内のまま。同じ会話の次の依頼が最初の依頼として型を受け取る", async t => {
  const root = await fixture(t);
  const plain = await plainFixture(t);
  for (const provider of ["claude", "copilot"]) {
    const id = `conv-greet-${provider}`;
    for (const prompt of ["こんにちは", "ありがとうございます！", "Thanks!", "よろしくお願いします"]) {
      assert.equal(route(root, provider, prompt, { id }).message, route(plain, provider, prompt).message, `${provider}: ${prompt}`);
    }
    assert.deepEqual(await marks(root), [], "あいさつには印を置かない");
    // あいさつの後に頼みが続く文は、あいさつだけと見なさない（置き換えの形・足す形の両方）。
    const mixed = "こんにちは。売上表の列幅を広げてください";
    assert.equal(route(root, provider, mixed, { id }).message, `${route(plain, provider, mixed).message}\n${ADDED_A}`);
    assert.ok(route(root, provider, "こんにちは。在庫のアプリを作りたいです", { id: `${id}-new` }).message.includes(`\n${firstResponseTypeA()}`));
    await rm(join(root, MARK_DIRECTORY), { recursive: true, force: true });
  }
});

test("会話の ID が無い入力: 足す形は出さず今の案内のまま（印を置けないので毎回足さない）。置き換えの形は出すが印は置かない", async t => {
  const root = await fixture(t);
  const plain = await plainFixture(t);
  for (const provider of ["claude", "copilot"]) {
    for (const prompt of ["検証環境に配備して", "在庫管理アプリ", "売上表の列幅を広げて", "続きをお願いします", "はい、それでお願いします", "1. 毎月の会議で、売上が落ちた地域を見つけて対策を決めたいです。\n2. 営業責任者 5 人"]) {
      assert.equal(route(root, provider, prompt, { id: null }).message, route(plain, provider, prompt, { id: null }).message, `${provider}: ${prompt}`);
    }
    // 会話の ID として使えない形（パスの区切りを含む）も、無い時と同じ。
    assert.equal(route(root, provider, "在庫管理アプリ", { id: "../evil" }).message, route(plain, provider, "在庫管理アプリ", { id: "../evil" }).message);
    assert.equal(route(root, provider, README_EXAMPLE, { id: null }).message, `${LANGUAGE}\n作業の入口の推定: define（新しい製品の依頼。skill: define-work は人の答えの後に読む）。対象の種類: rich-app, analysis。\n${firstResponseTypeA()}`);
  }
  assert.deepEqual(await marks(root), []);
});

test("同じ会話の 2 つ目からの依頼では型が出ず、依頼の記録が 0 件なら促しの 1 行だけが足される（3 回まで）。記録ができた後は出ず、印が消える。印に依頼の文が無い", async t => {
  for (const provider of ["claude", "copilot"]) {
    for (const [name, firstPrompt] of [["置き換えの後", README_EXAMPLE], ["足した後", "在庫管理アプリ"]]) {
      const root = await fixture(t);
      const plain = await plainFixture(t);
      const id = `conv-mark-${provider}`;
      const label = `${provider} ${name}`;
      const answer = "毎月の会議で、売上が落ちた地域を見つけて対策を決めたいです。使うのは営業責任者 5 人です。";
      const first = route(root, provider, firstPrompt, { id }).message;
      assert.ok(first.includes(TEMPLATE), first);
      assert.deepEqual(await marks(root), [`${id}.json`]);
      const mark = await readFile(join(root, MARK_DIRECTORY, `${id}.json`), "utf8");
      assert.deepEqual(Object.keys(JSON.parse(mark)).sort(), ["conversation", "kind", "nudges", "observedAt", "schemaVersion"]);
      assert.ok(!mark.includes("売上") && !mark.includes("アプリ") && !mark.includes("在庫"), mark);
      // 別の会話は、同じ案件でも（依頼の記録が無い間は）型を受け取る。
      assert.ok(route(root, provider, firstPrompt, { id: `${id}-other` }).message.includes(TEMPLATE));
      // 2 つ目の依頼（人の答え・別の作る頼み・配備の頼み）: 型は出ず、今の案内の全文の後ろに促しの 1 行だけ。
      const seconds = [answer, "売上を分析するアプリを作って", "検証環境に配備して"];
      assert.equal(seconds.length, NUDGE_LIMIT);
      for (const prompt of seconds) {
        const next = route(root, provider, prompt, { id }).message;
        assert.equal(next, `${route(plain, provider, prompt).message}\n${FIRST_RESPONSE_NUDGE}`, `${label}: ${prompt}`);
        assert.ok(!next.includes("最初の応答の型（") && !next.includes(FIRST_RESPONSE_PREFACE), next);
      }
      assert.ok(!(await readFile(join(root, MARK_DIRECTORY, `${id}.json`), "utf8")).includes("会議"));
      // 促しは NUDGE_LIMIT 回まで。その後も同じ会話に型は出ない（今の案内のまま）。
      for (const prompt of [answer, README_EXAMPLE, "在庫管理アプリ"]) assert.equal(route(root, provider, prompt, { id }).message, route(plain, provider, prompt).message, `${label}: 上限の後 ${prompt}`);
      assert.deepEqual(await marks(root), [`${id}-other.json`, `${id}.json`]);
      // 依頼の記録ができた後: 促しは出ず、この会話の印が消える（ほかの会話の印は残る）。
      await put(root, ...INTAKE_RECORD);
      await put(plain, ...INTAKE_RECORD);
      assert.equal(route(root, provider, "続きをお願いします", { id }).message, route(plain, provider, "続きをお願いします").message, label);
      assert.deepEqual(await marks(root), [`${id}-other.json`]);
    }
  }
});

test("依頼の記録ができた直後の依頼（促しの回数が残っている時）も、促しは出ず印が消える", async t => {
  const root = await fixture(t);
  const id = "conv-recorded";
  assert.ok(route(root, "claude", README_EXAMPLE, { id }).message.includes(TEMPLATE));
  await put(root, ...INTAKE_RECORD);
  const next = route(root, "claude", "骨子はこれで合っています", { id }).message;
  assert.ok(!next.includes("最初の応答の型"), next);
  assert.deepEqual(await marks(root), []);
});

test("型の後のあいさつ・お礼だけの文には促しを足さず、回数も数えない。答えの文には促しが付く", async t => {
  const root = await fixture(t);
  const id = "conv-thanks";
  assert.ok(route(root, "claude", README_EXAMPLE, { id }).message.includes(TEMPLATE));
  for (const prompt of ["ありがとう", "ありがとうございます！", "こんにちは", "Thanks"]) {
    const { message } = route(root, "claude", prompt, { id });
    assert.ok(!message.includes(NUDGE_HEAD) && !message.includes("最初の応答の型"), `${prompt}\n${message}`);
  }
  assert.equal(JSON.parse(await readFile(join(root, MARK_DIRECTORY, `${id}.json`), "utf8")).nudges, 0);
  for (const prompt of ["ありがとう。使うのは営業部長 5 人です。毎週月曜の会議で見ます。今回は予測は要りません。", "はい、それでお願いします", "月次の会議で使います。"]) {
    assert.ok(route(root, "claude", prompt, { id }).message.endsWith(`\n${FIRST_RESPONSE_NUDGE}`), prompt);
  }
});

test("型を渡した後に作業記録か製品の文書ができた案件では、同じ会話の次の依頼に促しを足さず、回数も数えない。今の案内と 1 字も違わない", async t => {
  const CLOSED_SESSION = ACTIVE_SESSION.replace("status: active", "status: completed").replace("phase: design", "phase: done");
  const added = {
    "進行中の作業記録": ["work/sessions/S-ONE.md", ACTIVE_SESSION],
    "閉じた作業記録": ["work/sessions/S-ONE.md", CLOSED_SESSION],
    "製品の文書（requirements）": ["docs/product/requirements/sales.md", "---\nstatus: draft\n---\n# 売上\n"],
    "製品の文書（ui）": ["docs/product/ui/売上-画面設計.md", "# 画面\n"],
  };
  for (const [name, file] of Object.entries(added)) {
    for (const provider of ["claude", "copilot"]) {
      for (const firstPrompt of ["ボタンの色を青にして", README_EXAMPLE]) {
        const root = await fixture(t);
        const plain = await plainFixture(t);
        const id = `conv-later-${provider}`;
        const label = `${name} ${provider}: ${firstPrompt}`;
        assert.ok(route(root, provider, firstPrompt, { id }).message.includes(TEMPLATE), label);
        // 記録ができる前は促しが付く（下の比べが、促しの出ない会話を見ていたのではない事）。
        assert.ok(route(root, provider, "次に文言も直して", { id }).message.endsWith(`\n${FIRST_RESPONSE_NUDGE}`), label);
        await put(root, ...file);
        await put(plain, ...file);
        for (const prompt of ["次に文言も直して", README_EXAMPLE, "検証環境に配備して", "1. 営業責任者 5 人です"]) {
          assert.equal(route(root, provider, prompt, { id }).message, route(plain, provider, prompt).message, `${label} → ${prompt}`);
        }
        assert.equal(JSON.parse(await readFile(join(root, MARK_DIRECTORY, `${id}.json`), "utf8")).nudges, 1, label);
      }
    }
  }
});

test("印が読めない（JSON でない・版が違う）会話は、型を渡した会話と見なし、型も促しも足さない（足す形をもう 1 度出さない）。今の案内と 1 字も違わない", async t => {
  for (const content of ["{broken", JSON.stringify({ schemaVersion: 2, conversation: "x", kind: "A", nudges: 0 }), "null", ""]) {
    const root = await fixture(t);
    const plain = await plainFixture(t);
    for (const provider of ["claude", "copilot"]) {
      const id = `conv-broken-${provider}`;
      assert.ok(route(root, provider, "検証環境に配備して", { id }).message.endsWith(`\n${ADDED_A}`));
      await put(root, `${MARK_DIRECTORY}/${id}.json`, content);
      for (const prompt of ["続けて", "検証環境に配備して", README_EXAMPLE]) {
        assert.equal(route(root, provider, prompt, { id }).message, route(plain, provider, prompt).message, `${JSON.stringify(content)} ${provider}: ${prompt}`);
      }
      assert.equal(await readFile(join(root, MARK_DIRECTORY, `${id}.json`), "utf8"), content, "読めない印は書き換えない");
    }
    // 依頼の記録ができた後は、読めない印も消える。
    await put(root, ...INTAKE_RECORD);
    for (const provider of ["claude", "copilot"]) route(root, provider, "続きをお願いします", { id: `conv-broken-${provider}` });
    assert.deepEqual(await marks(root), [], JSON.stringify(content));
  }
});

test("止める場面（明示の intent・作業記録の指定・無人の起動）では、空の案件でも型を渡さず、型を渡した会話でも促しを足さない。今の案内と 1 字も違わない", async t => {
  const empty = await fixture(t);
  const plain = await plainFixture(t);
  const STOPS = [{ args: ["--intent", "build"] }, { args: ["--intent", "define"] }, { args: ["--session", "S-NONE"] }, { env: { HARNESS_SESSION_ID: "S-NONE" } }, { env: { HARNESS_LOOP_ID: "L-1" } }, { env: { HARNESS_DRIVE_ID: "D-1" } }];
  for (const provider of ["claude", "copilot"]) {
    for (const options of STOPS) {
      for (const prompt of [README_EXAMPLE, "検証環境に配備して", "在庫管理アプリ"]) {
        assert.equal(route(empty, provider, prompt, options).message, route(plain, provider, prompt, options).message, `${provider} ${JSON.stringify(options)}: ${prompt}`);
      }
    }
  }
  assert.deepEqual(await marks(empty), [], "止める場面では印も置かない");
  // 型を渡した会話（印あり）の次の依頼でも、止める場面なら促しを足さず、回数も数えない。
  for (const provider of ["claude", "copilot"]) {
    const id = `conv-stop-${provider}`;
    assert.ok(route(empty, provider, README_EXAMPLE, { id }).message.includes(TEMPLATE));
    for (const options of STOPS) {
      const { message } = route(empty, provider, "実装して", { id, ...options });
      assert.equal(message, route(plain, provider, "実装して", options).message, `${provider} ${JSON.stringify(options)}`);
    }
    assert.equal(JSON.parse(await readFile(join(empty, MARK_DIRECTORY, `${id}.json`), "utf8")).nudges, 0);
    // 止める場面でなければ促しが付く（上の比べが、促しの出ない会話を見ていたのではない事）。
    assert.ok(route(empty, provider, "実装して", { id }).message.endsWith(`\n${FIRST_RESPONSE_NUDGE}`));
  }
});

test("依頼の記録・製品の文書・作業記録のどれかがある案件と、案件でない根では、型も促しも出ず、今の案内と 1 字も違わない", async t => {
  const cases = {
    "依頼の記録 1 件": async root => put(root, "docs/product/intake/20261201-000000-000-sales/intake.json", { id: "20261201-000000-000-sales", tier: 2, createdAt: "2026-12-01T00:00:00Z" }),
    "依頼の記録のフォルダーだけ（intake.json が無い。工程の読み手は依頼のまとまりとして数える）": async root => put(root, "docs/product/intake/20261201-資料/現行の帳票.xlsx", "x"),
    "製品の文書 1 件（requirements）": async root => put(root, "docs/product/requirements/sales.md", "---\nstatus: draft\n---\n# 売上\n"),
    "製品の文書 1 件（requirements/要求）": async root => put(root, "docs/product/requirements/要求/REQ-01-売上.md", "# 売上\n"),
    "製品の文書 1 件（ui）": async root => put(root, "docs/product/ui/売上-画面設計.md", "# 画面\n"),
    "進行中の作業記録 1 件": async root => put(root, "work/sessions/S-ONE.md", ACTIVE_SESSION),
    "閉じた作業記録 1 件": async root => put(root, "work/sessions/S-OLD.md", "---\nid: S-OLD\ntitle: 前の作業\nstatus: completed\nintent: define\nphase: done\nupdated: 2026-11-08T00:00:00Z\n---\n\n# 作業セッション\n"),
    "案件でない根（product.config.json が無い）": null,
  };
  for (const [name, prepare] of Object.entries(cases)) {
    const root = await fixture(t, { product: Boolean(prepare) });
    const plain = await plainFixture(t, { product: Boolean(prepare) });
    if (prepare) { await prepare(root); await prepare(plain); }
    for (const provider of ["claude", "copilot"]) {
      for (const prompt of [README_EXAMPLE, "在庫管理アプリ", "検証環境に配備して"]) {
        const { message } = route(root, provider, prompt);
        assert.equal(message, route(plain, provider, prompt).message, `${name} ${provider}: ${prompt}`);
        assert.ok(!message.includes("最初の応答の型") && message.includes(TAIL), `${name} ${provider}: ${message}`);
      }
    }
    assert.deepEqual(await marks(root), [], name);
  }
  // 案件でない根の README の例文は、今の関門の案内。
  const harness = await fixture(t, { product: false });
  const text = route(harness, "claude", README_EXAMPLE).message;
  assert.ok(text.includes("作業の入口の推定: define（skill: define-work）。対象の種類: rich-app, analysis。最初の関門は「作るもの（要件）の決定」。") && text.includes(OLD_GATE), text);
});

test("作業記録の読みか、案件が空かの読みが失敗した時（docs・work・docs/product がファイルの時を含む）は、型が出ず、今の文が出て、終了コード 0", async t => {
  const broken = {
    // 作業記録が読めない（.md の名前のフォルダー）。
    "作業記録が読めない": root => mkdir(join(root, "work/sessions/broken.md"), { recursive: true }),
    // 製品の文書の置き場・資料の置き場がフォルダーでなくファイル（数えが失敗する）。
    "requirements がファイル": root => put(root, "docs/product/requirements", "フォルダーのはずの場所にあるファイル\n"),
    "intake がファイル": root => put(root, "docs/product/intake", "x"),
    // docs/product・docs・work がフォルダーでなくファイル（下の置き場が「無い」に見えても、0 件と数えない）。
    "docs/product がファイル": async root => { await rm(join(root, "docs/product"), { recursive: true, force: true }); await put(root, "docs/product", "x"); },
    "docs がファイル": async root => { await rm(join(root, "docs"), { recursive: true, force: true }); await put(root, "docs", "x"); },
    "work がファイル": async root => { await rm(join(root, "work"), { recursive: true, force: true }); await put(root, "work", "x"); },
  };
  for (const [name, prepare] of Object.entries(broken)) {
    const root = await fixture(t);
    await prepare(root);
    if (name !== "作業記録が読めない") await assert.rejects(firstResponseState(root), undefined, name);
    for (const provider of ["claude", "copilot"]) {
      for (const prompt of [README_EXAMPLE, "在庫管理アプリ"]) {
        const { message } = route(root, provider, prompt);
        assert.ok(!message.includes("最初の応答の型"), `${name}: ${message}`);
        assert.ok(message.startsWith(`${LANGUAGE}\n`) && message.includes(TAIL), `${name}: ${message}`);
      }
      assert.ok(route(root, provider, README_EXAMPLE).message.includes(OLD_GATE), name);
    }
    assert.deepEqual(await marks(root), [], name);
    // 読めていない時は、Copilot の会話の始めの控えも出さない（work がファイルの時は、変更前から会話の始めの hook 自体が失敗するので見ない）。
    if (name.startsWith("docs")) assert.ok(!JSON.parse(hook(root, "context", "copilot", { timestamp: Date.now(), cwd: "/workspace", sessionId: "s-file", source: "new" }).stdout).additionalContext.includes("まだありません（資料 "), name);
  }
});

test("Copilot の後の置き場（.claude 側）では、空の案件でも型も控えも出ず {} を返し、印も置かない", async t => {
  const root = await fixture(t);
  await put(root, ".github/hooks/harness.json", await readFile(join(repository, ".github/hooks/harness.json"), "utf8"));
  const mirrored = { timestamp: 1_765_000_000_000, cwd: root, session_id: "c0b1a2d3-0000-4000-8000-000000000001" };
  for (const prompt of [README_EXAMPLE, "検証環境に配備して"]) {
    for (const [action, extra] of [["route", { hook_event_name: "UserPromptSubmit", prompt }], ["context", { hook_event_name: "SessionStart", initial_prompt: prompt, source: "new" }]]) {
      const result = hook(root, action, "claude", { ...mirrored, ...extra }, { env: { COPILOT_CLI: "1" } });
      assert.equal(result.stdout, "{}\n", action);
    }
  }
  assert.deepEqual(await marks(root), []);
  // 同じ入力で COPILOT_CLI だけを外すと、型が出る（見分けの外では今のとおり動く）。
  const plain = hook(root, "route", "claude", { ...mirrored, hook_event_name: "UserPromptSubmit", prompt: README_EXAMPLE });
  assert.ok(JSON.parse(plain.stdout).additionalContext.includes(TEMPLATE));
});

test("会話の始めの控えは、provider が copilot で案件が空の時だけ出る。開始時の文は 4,000 字以下で、1 行目は、新しく作る依頼で型がある時は型が先と言う", async t => {
  const start = (root, provider) => JSON.parse(hook(root, "context", provider, provider === "claude" ? { hook_event_name: "SessionStart", session_id: "s-1", source: "startup" } : { timestamp: Date.now(), cwd: "/workspace", sessionId: "s-1", source: "new" }).stdout).additionalContext;
  const FALLBACK = "- この案件には、依頼の記録・製品の文書・進行中の作業記録がまだありません（資料 ";
  const FIRST_RULE = "- 変更を伴う依頼では harness/skills/orchestrate-work/SKILL.md を読み（新しく作る依頼で、依頼の時の案内に「最初の応答の型」がある時は型が先。AGENTS.md は文脈にあれば読み直さない）、修正の大きさ（小・中・大）で進め方と確認量を決める。";
  const empty = await fixture(t);
  const copilot = start(empty, "copilot");
  assert.ok(copilot.includes(copilotFallbackLine(0)), copilot);
  assert.ok(chars(copilot) <= 4000, String(chars(copilot)));
  assert.ok(!start(empty, "claude").includes(FALLBACK));
  for (const provider of ["claude", "copilot"]) assert.ok(start(empty, provider).includes(FIRST_RULE), provider);
  // 資料がある時は件数が入る。
  await put(empty, "docs/product/intake/売上の定義.md", "x");
  assert.ok(start(empty, "copilot").includes(copilotFallbackLine(1)));
  // 空でない案件・案件でない根には出ない。
  const recorded = await fixture(t);
  await put(recorded, "docs/product/intake/20261201-000000-000-sales/intake.json", { id: "20261201-000000-000-sales", tier: 2, createdAt: "2026-12-01T00:00:00Z" });
  const documented = await fixture(t);
  await put(documented, "docs/product/functions/FN-01-売上.md", "# 売上\n");
  const working = await fixture(t);
  await put(working, "work/sessions/S-ONE.md", ACTIVE_SESSION);
  const harness = await fixture(t, { product: false });
  for (const root of [recorded, documented, working, harness]) {
    const text = start(root, "copilot");
    assert.ok(!text.includes(FALLBACK), text);
    assert.ok(text.includes(FIRST_RULE));
  }
});

// 時間切れの道: 案件に写した tools/lib/first-response.mjs を、案件が空かの読み（firstResponseState）だけを遅らせる包みに替えて、
// hook の打ち切り（FIRST_RESPONSE_TIMEOUT_MS = 1.5 秒）を実際に通す。hook の本体には試験用の口を足していない。
async function slowFirstResponse(root, delayMs) {
  await cp(join(root, "tools/lib/first-response.mjs"), join(root, "tools/lib/first-response-real.mjs"));
  await writeFile(join(root, "tools/lib/first-response.mjs"), [
    'export * from "./first-response-real.mjs";',
    'import { firstResponseState as real } from "./first-response-real.mjs";',
    `export async function firstResponseState(root) { await new Promise(done => setTimeout(done, ${delayMs})); return real(root); }`,
    "",
  ].join("\n"));
}

test("案件が空かの読みが時間切れ（1.5 秒）の時は、型も控えも出ず、今の文が出て、印を置かず、終了コード 0。遅れが無ければ同じ包みで型が出る", async t => {
  const source = await readFile(join(repository, "tools/agent-hook.mjs"), "utf8");
  assert.match(source, /const FIRST_RESPONSE_TIMEOUT_MS = 1500;/);
  // 包みが動きを変えていない事（遅れ 0 なら、置き換えの型 A・足す型 A・控えが出る）。
  const quick = await fixture(t);
  await slowFirstResponse(quick, 0);
  assert.ok(route(quick, "claude", README_EXAMPLE).message.includes(TEMPLATE));
  assert.ok(route(quick, "claude", "検証環境に配備して").message.endsWith(`\n${ADDED_A}`));
  const start = root => JSON.parse(hook(root, "context", "copilot", { timestamp: Date.now(), cwd: "/workspace", sessionId: "s-slow", source: "new" }).stdout).additionalContext;
  assert.ok(start(quick).includes(copilotFallbackLine(0)));
  // 遅れ 6 秒（打ち切りの 1.5 秒より十分に長い）。hook は読みを待たずに今の文を出して終わる。
  const slow = await fixture(t);
  await slowFirstResponse(slow, 6000);
  for (const provider of ["claude", "copilot"]) {
    for (const [prompt, expected] of [[README_EXAMPLE, null], ["検証環境に配備して", BEFORE["検証環境に配備して"]]]) {
      const began = Date.now();
      const { message } = route(slow, provider, prompt);
      const elapsed = Date.now() - began;
      assert.ok(!message.includes("最初の応答の型"), message);
      if (expected) assert.equal(message, expected); else assert.ok(message.includes(OLD_GATE), message);
      assert.ok(message.includes("推定は実行の許可ではありません。"), message);
      assert.ok(elapsed >= 1400, `打ち切りまで待っている: ${elapsed} ms`);
      assert.ok(elapsed < 6000, `遅い読みの終わりを待たない: ${elapsed} ms`);
    }
  }
  assert.deepEqual(await marks(slow), []);
  const text = start(slow);
  assert.ok(!text.includes("まだありません（資料 "), text);
  assert.ok(text.includes("harness/skills/orchestrate-work/SKILL.md を読み"), text);
});

// 条件を 1 つずつ外した時の動き（hook を通さず、決める関数を直接呼ぶ）。条件ごとに、外すと結果が変わる場面を 1 つ以上持つ。
test("型を渡す条件: 案件が空・会話で初めて・止める場面でない・進行中の作業記録が無い、の 1 つでも外れると型を渡さず、置き換えは newProduct かつ define の時だけ", async t => {
  const EMPTY = { product: true, intakeRecords: 0, productDocs: 0, sessions: 0, materials: [] };
  const NEW_DEFINE = { id: "define", newProduct: true, workload: { selectedIds: ["rich-app"] } };
  let count = 0;
  const plan = async (overrides = {}, { root, input } = {}) => {
    const target = root ?? await fixture(t, { product: false });
    return firstResponsePlan(target, input === undefined ? { session_id: `unit-${count += 1}` } : input, { prompt: "在庫のアプリを作って", state: EMPTY, focusNone: true, selected: NEW_DEFINE, blocked: false, ...overrides });
  };
  const replaced = { kind: "template", text: `${firstResponseRouteLine(["rich-app"])}\n${firstResponseTypeA()}` };
  const appended = { kind: "append", text: ADDED_A };
  const none = { kind: "none" };
  assert.deepEqual(await plan(), replaced);
  // 置き換えの 2 つの条件（どちらが欠けても、今の案内を残して足す形になる）。
  assert.deepEqual(await plan({ selected: { ...NEW_DEFINE, newProduct: false } }), appended);
  for (const id of ["build", "release", "review", "incident", "mock-ui", "improve-harness"]) assert.deepEqual(await plan({ selected: { ...NEW_DEFINE, id } }), appended, id);
  // 案件が空・止める場面でない・進行中の作業記録が無い（置き換えの形でも足す形でも渡さない）。
  for (const selected of [NEW_DEFINE, { ...NEW_DEFINE, id: "release", newProduct: false }]) {
    for (const [name, overrides] of Object.entries({
      "案件でない": { state: { product: false } },
      "依頼の記録 1 件": { state: { ...EMPTY, intakeRecords: 1 } },
      "製品の文書 1 件": { state: { ...EMPTY, productDocs: 1 } },
      "作業記録 1 件": { state: { ...EMPTY, sessions: 1 } },
      "案件が空かを読めていない": { state: null },
      "止める場面": { blocked: true },
      "進行中の作業記録の読みが済んでいない": { focusNone: false },
      "振り分けを読めていない": { selected: null },
      "あいさつだけの文": { prompt: "こんにちは！" },
    })) {
      const effective = name === "振り分けを読めていない" ? overrides : { selected, ...overrides };
      assert.deepEqual(await plan(effective), none, `${name}（${selected.id}）`);
    }
  }
  // 会話の ID が無い・使えない形: 足す形は渡さず、置き換えの形は渡す。
  for (const input of [{}, { session_id: "../evil" }, { sessionId: 12 }]) {
    assert.deepEqual(await plan({ selected: { ...NEW_DEFINE, newProduct: false } }, { input }), none, JSON.stringify(input));
    assert.deepEqual(await plan({}, { input }), replaced, JSON.stringify(input));
  }
  // 会話で初めて: 同じ会話の 2 回目は型でなく促し。止める場面では促しも出さず、回数も数えない。
  const root = await fixture(t, { product: false });
  const input = { session_id: "unit-same" };
  assert.deepEqual(await plan({ selected: { ...NEW_DEFINE, newProduct: false } }, { root, input }), appended);
  assert.deepEqual(await plan({ blocked: true }, { root, input }), none);
  assert.deepEqual(await plan({ prompt: "ありがとう" }, { root, input }), none);
  for (let turn = 1; turn <= NUDGE_LIMIT; turn += 1) assert.deepEqual(await plan({}, { root, input }), { kind: "nudge", text: FIRST_RESPONSE_NUDGE }, `促し ${turn} 回目`);
  assert.deepEqual(await plan({}, { root, input }), none, "促しは 3 回まで");
  // 印がある会話でも、作業記録か製品の文書が 1 件でもあれば促しを足さない（回数も数えない）。
  const later = { session_id: "unit-later" };
  assert.deepEqual(await plan({}, { root, input: later }), replaced);
  assert.deepEqual(await plan({ state: { ...EMPTY, sessions: 1 } }, { root, input: later }), none, "作業記録 1 件");
  assert.deepEqual(await plan({ state: { ...EMPTY, productDocs: 1 } }, { root, input: later }), none, "製品の文書 1 件");
  assert.deepEqual(await plan({ state: { ...EMPTY, materials: ["a.md"] } }, { root, input: later }), { kind: "nudge", text: FIRST_RESPONSE_NUDGE }, "資料だけが増えた時は促す（回数は 1 回目）");
  assert.equal(JSON.parse(await readFile(join(root, MARK_DIRECTORY, "unit-later.json"), "utf8")).nudges, 1);
  // 資料がある時は型 B（置き換え・足すの両方）。
  const withMaterials = { ...EMPTY, materials: ["a.md", "b.md"] };
  assert.deepEqual(await plan({ state: withMaterials }), { kind: "template", text: `${firstResponseRouteLine(["rich-app"])}\n${firstResponseTypeB(2, "a.md、b.md")}` });
  assert.deepEqual(await plan({ state: withMaterials, selected: { ...NEW_DEFINE, id: "release" } }), { kind: "append", text: `${FIRST_RESPONSE_PREFACE}\n${firstResponseTypeB(2, "a.md、b.md", { conditional: true })}` });
  // 印を置けない根（.harness がファイル）: 足す形は渡さない（毎回足し続けないため）。置き換えの形は渡す。
  const unwritable = await fixture(t, { product: false });
  await put(unwritable, ".harness", "x");
  assert.deepEqual(await plan({ selected: { ...NEW_DEFINE, newProduct: false } }, { root: unwritable }), none);
  assert.deepEqual(await plan({}, { root: unwritable }), replaced);
});
