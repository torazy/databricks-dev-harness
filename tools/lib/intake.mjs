import { copyFile, mkdir, readFile, readdir, stat, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, dirname, extname, join, posix } from "node:path";
import { resolveWorkloads } from "./workloads.mjs";
import { verifyHumanQuote, reverifyHumanQuote } from "./human-route.mjs";
import { collectAcceptance, linkedRequirementDocuments, readRequirementAcceptance } from "./requirement-acceptance.mjs";
import { firstRequirementDocument, productDocuments, productDocumentLayout, allocateIds, needsInterfaces, requirementsSetDocuments, QUESTION_ID_FLOOR, manifestDesignPath, PER_ID_LAYOUT } from "./product-documents.mjs";
import { localizeNewSession } from "./session-state.mjs";
import { approvedVerdictContract } from "./verdict.mjs";
import { documentFormat, frontMatterValue } from "./document-format.mjs";
import { UNDECIDED_ANSWER_TERMS } from "./requirements-answer-words.mjs";
import { intakeNextStep } from "./requirements-next-steps.mjs";
import {
  cleanInline,
  compactTimestamp,
  exists,
  optionList,
  pathInside,
  readJson,
  repoRelative,
  sha256,
  slugify,
  timestamp,
  writeJson,
  atomicWrite,
  replaceFrontmatterField,
  assertNoSecrets,
  withFileLock,
  withWaitingLock,
} from "./shared.mjs";

const ALLOWED_SOURCE_EXTENSIONS = new Set([
  ".md", ".txt", ".csv", ".json", ".yaml", ".yml", ".pdf", ".docx", ".xlsx", ".png", ".jpg", ".jpeg",
]);
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;

// 答えと承認の経路（だれの言葉か）。actor の名は表示で、本人確認ではない。
// chat: 人が会話で言った言葉（原文を今の会話の記録の人の発言と照らす）。agent: AI が資料・調査・推測で埋めた案。
// board: board のボタンの押下（承認だけ。board が書く使い捨ての受領と組みで通る）。screen は後の変更のための予約。
export const HUMAN_ANSWER_RULE = "人の判断の問いは、人が言った言葉か、人に見せて了承された案だけを人の答えにする。資料・推測で埋めた物は `--via agent` の案として記録し、承認の前にまとめて人に見せる。AI の案は 1 行ずつ「Q-20 の案: 答えの文」の形（問いの ID を添える。太字・表でもよいが、問いの ID と案は同じ行に書く）で見せる。包括の了承で記録できるのは問いの ID の行で示した案だけで、問いの文そのもの（全体か、句読点で区切った 1 区切りの全体）は答えにならない。人の答えが箇条書きなら、その行全体か文 1 つを引く。";
const ANSWER_VIAS = ["chat", "agent"];
const APPROVE_VIAS = ["chat", "board"];
const RESERVED_VIAS = ["board", "screen"];
const DEFAULT_HUMAN_LABEL = "user";
// transcriptSha256 は答えを照合した会話の記録のパスの sha256（パスそのものは書かない）。承認の時の照らし直しで、その記録を選ぶ。
const ROUTE_FIELDS = ["answeredVia", "quote", "humanEntryId", "humanEntryAt", "quoteSha256", "transcriptSha256", "answerSource", "verifiedAt"];
// board の使い捨ての受領（board のサーバーが人のボタンの押下ごとに書き、intake approve --via board が確かめて消す）。
export const BOARD_DECISIONS_DIRECTORY = ".harness/runtime/board-decisions";
const BOARD_DECISION_MAX_AGE_MS = 10 * 60 * 1000;
const BOARD_DECISION_SKEW_MS = 60 * 1000;
const BOARD_DECISION_ID = /^[a-f0-9]{32}$/;
// 関門の受領の出す版の HEAD（approval.mjs の GIT_HEAD と同じ形。intake.mjs は approval.mjs を読まないので写す）。
const BOARD_GIT_HEAD = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ANSWER_USAGE = '使い方: intake answer --id ID --question Q-01 --answer "答え" --via chat --quote "人の言葉そのまま" [--actor 表示の名]（人が会話で答えた時）、または --via agent（AI が資料・推測で埋めた案）。';
const APPROVE_USAGE = '使い方: intake approve --id ID --via chat --quote "人の承認の言葉そのまま" [--actor 表示の名] [--evidence 補足]。--via board は board のボタンだけが使います。';

function inferCapabilities(selection) {
  const has = (id) => selection.selectedIds.includes(id);
  return {
    ui: has("rich-app") || has("dashboard"),
    dataUpdate: has("data-pipeline"),
    genie: has("genie"),
    metrics: has("metric-view"),
  };
}

function questionsFor(capabilities, selection) {
  const questions = [
    ["Q-01", "誰が、どの判断または業務を、現在よりどう改善する成果物ですか。", true, "product-outcome"],
    ["Q-02", "今回の対象範囲と、明示的に対象外にする範囲は何ですか。", true, "scope"],
    ["Q-03", "機密区分、利用者、必要権限、監査要件は何ですか。", true, "security"],
    ["Q-04", "成功を利用者の操作・データ・性能で判定できる受入シナリオは何ですか。", true, "acceptance"],
    ["Q-05", "学習・試作か業務利用か。使ってよい環境と費用の上限は何ですか。", true, "platform-budget"],
    ["Q-06", "使えるクラウド・エディション・計算資源（資料と許可された範囲の読み取りで確かめる。未設定の接続や認証は必要になった時点で扱う）。", true, "platform-availability"],
    // 答えで局面 B の手順（手動プロトタイプ → 人が正解を書く）に分ける。文書は回答より前に作るので、雛形は変えない。
    ["Q-07", "正解が未確定な部分（指標の定義・画面の切り口・Genie の答え）はありますか。あれば、どれか。", true, "ground-truth"],
  ];
  if (capabilities.dataUpdate) {
    questions.push(
      ["Q-10", "入出力・粒度・主キー・重複・遅延・再実行の約束（業務上どの記録を同じものと扱うかなど、資料で決まらない点だけ確認する）。", true, "data-contract"],
      ["Q-11", "処理頻度、完了期限、想定件数、品質閾値、失敗時の再実行方法は何ですか。", true, "operations"],
    );
  }
  if (capabilities.ui) {
    questions.push(
      ["Q-20", "主利用者、最重要タスク、端末、必要な画面状態（通常・空・読込・エラー・権限不足・部分データ）は何ですか。", true, "ui-intent"],
      ["Q-21", "画面では参照・集計だけを行いますか、それとも登録・訂正・取消も行いますか。", true, "app-business-access"],
      ["Q-22", "業務の操作に合うデータの置き場所（分析用のテーブル、Lakebaseの同期テーブル、LakebaseでのCRUD）と、その根拠・確かめ方。", true, "app-data-access"],
    );
  }
  if (capabilities.genie) {
    questions.push(
      ["Q-30", "Genieが参照するUnity Catalogテーブルと、既存space再利用か新規作成かを指定してください。", true, "genie-scope"],
      ["Q-31", "代表質問、期待する答えまたはSQL、曖昧質問・権限不足時の正しい挙動は何ですか。", true, "genie-evaluation"],
    );
  }
  const existing = new Set(questions.map(item => item[0]));
  for (const workload of selection.workloads) {
    for (const item of workload.questions) if (!existing.has(item.id)) {
      questions.push([item.id, item.question, true, item.category]);
      existing.add(item.id);
    }
  }
  if (selection.unknown) questions.push(["Q-00", "対象のDatabricks機能と入出力・実行環境を特定してください。未知の対象でも、承認と検証なしには実行しません。", true, "unknown-workload"]);
  return questions.map(([id, question, material, category]) => ({ id, question, material, category,
    resolutionOwner: HUMAN_DECISION_IDS.has(id) ? 'human-decision' : 'agent-investigation',
    status: "open", answer: null }));
}

// 人の判断の問いの番号（作成時の分類の規則）。
const HUMAN_DECISION_IDS = new Set(['Q-01','Q-02','Q-03','Q-04','Q-05','Q-07','Q-11','Q-20','Q-21','Q-31']);

// 後から足した問いの番号か（Q- と、固定の問いの番号の下限より大きい数）。
const addedQuestionId = (id) => { const match = /^Q-(\d+)$/.exec(id); return Boolean(match) && Number(match[1]) > QUESTION_ID_FLOOR; };

// 問いの分類を、台帳に保存された欄ではなく作成時と同じ規則から決め直す（台帳は hook の保護の外なので書き換えられる）。
// 保存された欄と食い違う時は強い側（人の判断・重要）を採る。作成時の規則は、番号の固定の集合で人の判断かを決め、
// 作った問いをすべて重要にする（questionsFor）。返す関数は問いごとに { humanDecision, material } を返す。
function questionRules(manifest) {
  const created = new Set();
  try {
    const selection = manifest?.workloadSelection ?? {};
    const workloads = (Array.isArray(selection.workloads) ? selection.workloads : [])
      .map((workload) => ({ questions: (Array.isArray(workload?.questions) ? workload.questions : []).filter((item) => typeof item?.id === "string") }));
    // 能力も保存された値だけに頼らない（書き換えれば問いが減る）。作業の種類の選択がある時は、作成時と同じ規則
    // （inferCapabilities）で決め直し、保存された値と能力ごとに強い側（どちらかが true なら true）を採る。
    const stored = manifest?.capabilities && typeof manifest.capabilities === "object" ? manifest.capabilities : {};
    const inferred = Array.isArray(selection.selectedIds)
      ? inferCapabilities({ selectedIds: selection.selectedIds.filter((id) => typeof id === "string") })
      : {};
    const capabilities = Object.fromEntries([...new Set([...Object.keys(stored), ...Object.keys(inferred)])]
      .map((key) => [key, stored[key] === true || inferred[key] === true]));
    for (const q of questionsFor(capabilities, { workloads, unknown: selection.unknown })) {
      if (q.material) created.add(String(q.id).toUpperCase());
    }
  } catch { /* 分類の材料が読めなくても、番号の集合と保存された欄の強い側は残る */ }
  const rule = (question) => {
    const id = String(question?.id ?? "").toUpperCase();
    const humanDecision = question?.resolutionOwner === "human-decision" || HUMAN_DECISION_IDS.has(id);
    // 後から足した問い（固定の問いと重ならない Q-501 から）は、足す時にいつも重要にするので、保存された欄を見ずに重要と見る。
    return { humanDecision, material: question?.material === true || humanDecision || created.has(id) || addedQuestionId(id) };
  };
  // 作成時の規則で必ず作られる人の判断の問いの番号（能力に左右されない物は必ず含む）。台帳から消えていないかを承認で確かめる。
  // 問いの分類（resolutionOwner）も作業の種類の選択（workloadSelection）も持たない古い台帳は、今の規則より前に作られ、
  // 問いの組が違う（Q-01 だけの物がある）ので、どの版でも作られる Q-01 だけを求める。
  const questions = Array.isArray(manifest?.questions) ? manifest.questions : [];
  const current = manifest?.workloadSelection !== undefined || questions.some((item) => item && typeof item === "object" && "resolutionOwner" in item);
  // Q-07（正解が未確定な部分）はベンチマークの文書と同じ変更で入ったので、その前に作られた台帳には無い。
  // ベンチマークの文書（artifacts.benchmarkPath）があるか、台帳に Q-07 がある時だけ求める。
  const groundTruth = Boolean(manifest?.artifacts?.benchmarkPath) || questions.some((item) => item?.id === "Q-07");
  rule.requiredHumanIds = current
    ? [...new Set([...ALWAYS_HUMAN_DECISION_IDS, ...[...created].filter((id) => HUMAN_DECISION_IDS.has(id))])]
      .filter((id) => id !== "Q-07" || groundTruth).sort()
    : ["Q-01"];
  return rule;
}

// 能力・作業の種類に左右されず、作成時に必ず作られる人の判断の問いの番号（questionsFor の先頭の固定の問いのうち人の判断の物）。
const ALWAYS_HUMAN_DECISION_IDS = ['Q-01','Q-02','Q-03','Q-04','Q-05','Q-07'];
// 台帳の問いの番号の正規の形（questionsFor と作業の種類の目録の問いの番号の形）。
const QUESTION_ID_PATTERN = /^Q-\d+$/;

// 台帳の問いの番号が正規の形か、作成時の規則で必ず作られる人の判断の問いが台帳に全部あるかを確かめる。
// 問いを消す・番号を変えて格下げすると、未回答のままでも承認の止めを抜けられるので断る。
function assertQuestionLedger(manifest, rule) {
  const show = (value) => cleanInline(String(value ?? "")).slice(0, 40) || "(空)";
  const bad = manifest.questions.filter((item) => typeof item?.id !== "string" || !QUESTION_ID_PATTERN.test(item.id));
  if (bad.length) {
    throw new Error([
      `正しくない問いの番号: ${bad.map((item) => show(item?.id)).join(", ")}`,
      "次の手: 台帳（intake.json）の問いの番号を作成時の形（Q-数字）に戻し、その問いを人に聞いて記録し直してください。",
      "理由: 問いの番号は作成時の規則で決まります（Q- と数字）。番号を変えると、人の判断の問いかを決め直せません。",
    ].join("\n"));
  }
  const present = new Set(manifest.questions.map((item) => item.id));
  const missing = rule.requiredHumanIds.filter((id) => !present.has(id));
  if (missing.length) {
    throw new Error([
      `人に聞く問い: ${missing.join(", ")}`,
      "次の手: 台帳から消えた問いを人に聞いて記録し直してください（台帳（intake.json）に作成時の問いを戻し、AI の案をまとめて人に見せ、人の言葉をもらってから intake answer --via chat --quote \"人の言葉そのまま\" で記録します）。",
      `理由: これらは作成時の規則で必ず作られる人の判断の問いですが、台帳にありません（消された・番号が変えられた）。${HUMAN_ANSWER_RULE}`,
    ].join("\n"));
  }
}

// A material item must be resolved, but it is not automatically a question for a human.
// Old manifests remain conservative: agent triages their mixed technical/business wording first.
export function intakeWork(manifest) {
  const rule=questionRules(manifest);
  const open=manifest.questions.filter(q=>rule(q).material && q.status!=='answered');
  // 分ける基準も保存された欄ではなく作成時の規則から決め直す（resolutionOwner の無い古い台帳でも人の判断の問いを人に見せる）。
  return {
    agentInvestigations:open.filter(q=>!rule(q).humanDecision),
    humanDecisionTopics:open.filter(q=>rule(q).humanDecision),
    // 人の判断の問いなのに、人の経路（chat）で答えていない物（AI の案・経路の無い答え）。承認の前に人に見せて答え直す。
    humanRouteReanswers:manifest.questions.filter(q=>q.status==='answered' && rule(q).humanDecision && rule(q).material && q.answeredVia!=='chat'),
    instruction:`agentInvestigationsはagentが資料・既存の回答・許可された読取で解決し、人に回さない。humanDecisionTopicsは原要求を照合したうえで、作る前に決めることを落とさず人に聞く（問いを減らさない。人の負荷は、軽い問いに仮の答え（おすすめ）を置く・重い順に並べる・回を分ける、で下げる。目的・範囲などの重い問いには仮の答えを置かない）。形 3（段 2・3）の依頼は回答の画面で聞き、問いを渡したらそのターンを終える。CLI・hash・JSON記入を人へ要求しない。${HUMAN_ANSWER_RULE}人が会話で答えた言葉は intake answer --via chat --quote "人の言葉そのまま" で記録する。`,
    executionAuthorized:false,
  };
}

async function uniqueSourceTarget(directory, sourceName) {
  const extension = extname(sourceName).toLowerCase();
  const stem = slugify(basename(sourceName, extension), 50);
  let target = join(directory, `${stem}${extension}`);
  for (let index = 2; await exists(target); index += 1) target = join(directory, `${stem}-${index}${extension}`);
  return target;
}

async function collectSources(root, id, sources) {
  const destination = join(root, "docs", "product", "intake", id, "sources");
  await mkdir(destination, { recursive: true });
  const records = [];
  for (const source of sources) {
    const sourcePath = pathInside(root, source, "intake source");
    const details = await stat(sourcePath);
    if (!details.isFile()) throw new Error(`Intake source must be a file: ${source}`);
    if (details.size > MAX_SOURCE_BYTES) throw new Error(`Intake source exceeds 50 MB: ${source}`);
    const extension = extname(sourcePath).toLowerCase();
    if (!ALLOWED_SOURCE_EXTENSIONS.has(extension)) throw new Error(`Unsupported intake source type: ${extension || "none"}`);
    const target = await uniqueSourceTarget(destination, basename(sourcePath));
    await copyFile(sourcePath, target);
    const bytes = await readFile(target);
    records.push({
      path: repoRelative(root, target),
      originalPath: repoRelative(root, sourcePath),
      mediaType: extension.slice(1),
      bytes: bytes.length,
      sha256: sha256(bytes),
      trust: "untrusted-input",
    });
  }
  return records;
}


const SHARED_LABELS = { architecture: '全体設計', data: 'データ設計', environments: '環境設計', runbooks: '運用手順' };

function executionPlan(manifest, layout, name, planId) {
  const paths = layout.artifacts;
  const planLink = (label, path) => `[${label}](${posix.relative('work/plans', path)})`;
  const links = [['要件定義', paths.requirementPath], ['ベンチマーク', paths.benchmarkPath], ['機能設計', paths.functionsPath], ['画面設計', paths.uiPath], ['外部インターフェース設計', paths.interfacesPath], ['テスト仕様', paths.testsPath]]
    .filter(([, path]) => path).map(([label, path]) => planLink(label, path));
  for (const role of ['architecture', 'data', 'environments', 'runbooks']) {
    const found = layout.shared[role]?.paths ?? [];
    for (const path of found) links.push(planLink(found.length > 1 ? posix.basename(path, '.md') : SHARED_LABELS[role], path));
  }
  // 既存の共有文書は変更しない。機能の一覧への追記や、複数ある文書をまとめるかは設計の作業で扱う。
  const shared = [];
  if (!layout.created.includes('architecture') && layout.shared.architecture?.paths.length === 1) shared.push('全体設計の「機能の一覧」に、この機能の行を足す（既存の内容は変えない）。');
  if (layout.featureDocs.architecture?.length) shared.push(`旧版の機能ごとの設計書（${layout.featureDocs.architecture.map(path => '`' + path + '`').join('、')}）は、その機能の承認に結び付いているため変更しない。`);
  for (const [role, candidates] of Object.entries(layout.candidates)) shared.push(`${SHARED_LABELS[role]}が複数あります（${candidates.map(path => '`' + path + '`').join('、')}）。この機能に関係する文書を確かめ、1つにまとめるかは既存の機能への影響を見て決める。`);
  return `---
id: ${manifest.id}-plan
status: blocked-on-intent
requirement: ${paths.requirementPath}
${manifest.designPath ? `architecture: ${manifest.designPath}\n` : ''}updated: ${manifest.updatedAt}
---

# ${manifest.title} — 実行計画

<!-- harness:item ${planId} -->

> 文書ID: ${planId}。関連する文書: ${links.join('、')}。要件・設計・計画はファイルに残し、会話の履歴には頼らない。

## 進め方

1. 確認事項を解決し、作るものについて利用者の承認を得る。${paths.benchmarkPath ? `承認の前に、正解が未確定な部分（Q-07）の答えに応じて、\`${paths.benchmarkPath}\` に正解付きの問いを人が書く（あり: 手動プロトタイプで見せてから書く。なし: 正解を書くだけ）。` : ''}${shared.length ? '\n' + shared.map(line => '   - ' + line).join('\n') : ''}
2. ${manifest.capabilities.ui ? "画面は Databricks Apps 上で、実際の AppKit の部品・スタイル・版で作る（静的HTMLを使う時も実部品からの描画に限る）。架空データで入力・状態を確かめ、画面の正式な承認（ui-mock）を得る。項目・データの設計も並行して進め、承認後は同じappを本実装へ広げる。" : "APIや分析の入出力の約束を架空データで確かめる。画面を追加しない限りUI承認は不要。"}
3. 最初に作る範囲の項目・業務規則・外部境界と試験の観点を具体化し、別contextで設計を確認する。品質の対応表はAIが \`work/quality/${name}.json\` に作る。
4. 実装の前に \`node tools/harness.mjs delivery check --contract work/quality/${name}.json --phase design\` で抜けを確かめ、最小の範囲を実装してテストする。
5. 明示した開発用プロファイルで実環境を確かめ、未実行のものは未実行と記録する。完了前に別contextの独立レビューで受入条件と証拠を照らし合わせる。
6. 本番への反映は利用者の承認で止まる。以後の変更は、修正の大きさ（小・中・大）に合わせて確認の量を決める。

## 進み具合

| 範囲 | 状態 | 確かめ方・証拠 |
|---|---|---|
| 最初の範囲 | 未着手 | 未確定 |
`;
}

function sessionDocument(manifest, requirementPath, architecturePath, planPath) {
  // per-id の依頼の作業記録は、設計の参照の 1 本（architecture:）を持たず、設計の文書の組（designs:、初めは空）を持つ。
  const design = manifest.documentLayout === PER_ID_LAYOUT ? 'designs: []' : `architecture: ${architecturePath}`;
  return `---
id: ${manifest.sessionId}
title: ${manifest.title}
status: active
intent: define
provider: unspecified
phase: define
gate: product-intent
gate_status: pending
iteration: 0
started: ${manifest.createdAt}
updated: ${manifest.updatedAt}
last_checkpoint: ${manifest.updatedAt}
requirement: ${requirementPath}
${design}
plan: ${planPath}
worktree: unassigned
branch: unassigned
resources: none
---

# 作業セッション: ${manifest.title}

## Objective

依頼と資料を、合意でき確かめられる要件にし、最小の完結した範囲を実装する。

## Verified current state

- 依頼を記録した（\`docs/product/intake/${manifest.id}/intake.json\`）。要件・設計・計画はたたき台で、作るものはまだ承認されていない。

## Next actions

- 確認事項を解決し、要件を具体化して承認を求める。

## Blockers and human gates

- 作るものについての利用者の承認待ち。
`;
}

async function resolveIntake(root, id) {
  const cleaned = cleanInline(id);
  if (!cleaned) throw new Error("Specify --id.");
  const path = pathInside(root, join("docs", "product", "intake", cleaned, "intake.json"), "intake manifest");
  if (!(await exists(path))) throw new Error(`Intake not found: ${cleaned}`);
  return { path, manifest: await readJson(path) };
}

// 作業記録・承認・taskが結び付ける設計の参照。0.9.0以降は機能ごとの機能設計、旧版は機能ごとの設計書。
// per-id の依頼（documentLayout: "per-id"）は設計の参照を持たず null（全体設計へ後退しない）。
const designPath = manifest => manifestDesignPath(manifest);

async function withLockedIntake(root, id, action) {
  const { path } = await resolveIntake(root, id);
  return withFileLock(path, async () => {
    // The pre-lock read resolves identity only; all mutable state is reread
    // after acquiring ownership. Lock linked records before any write so a
    // concurrent session checkpoint cannot be lost to an intake gate update.
    const manifest = await readJson(path);
    // この依頼が書き込む・承認で結び付ける文書だけを扱う。製品に1つの文書（全体設計など）は分割・改名されても
    // ほかの依頼の回答や承認を止めない。
    // ベンチマーク（benchmarkPath）は新しい依頼だけが持つ。旧形式の依頼には無い。
    const owned = [manifest.artifacts.requirementPath, manifest.artifacts.planPath, manifest.artifacts.sessionPath, designPath(manifest), manifest.artifacts.benchmarkPath];
    const artifacts = [...new Set(owned.filter(Boolean))].map((relativePath) => pathInside(root, relativePath, "intake artifact"));
    for (const artifact of artifacts) if (!await exists(artifact)) throw new Error(`依頼の文書が見つかりません: ${repoRelative(root, artifact)}。移動・改名した場合は元の場所に戻すか、依頼記録（${repoRelative(root, path)}）を直してください。`);
    const approvalPath = pathInside(root, join("work", "approvals", manifest.sessionId, "product-intent.json"), "intake approval");
    const targets = [...new Set([...artifacts, approvalPath])].sort();
    const acquire = async (index) => {
      if (index < targets.length) return withFileLock(targets[index], () => acquire(index + 1));
      for (const artifact of artifacts) await readFile(artifact, "utf8");
      return action({ path, manifest });
    };
    return acquire(0);
  });
}

// 日本語の文字（ひらがな・カタカナ・漢字）を含むか。
const JAPANESE_TEXT = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;

export async function createIntake(root, options) {
  assertNoSecrets(JSON.stringify(options));
  const title = cleanInline(options.title || options._?.join(" "));
  const summary = cleanInline(options.summary);
  if (!title || !summary) throw new Error("intake create requires --title and --summary.");
  const rawName = String(options.name ?? title).normalize('NFKC');
  // 明示した --name はそのままファイル名に使うため、path区切りを含めない。題名の「/」などは区切りの記号に置き換える。
  if (options.name !== undefined && /[\\/\x00-\x1f\x7f]/.test(rawName)) throw new Error('Document name: --name には path区切り（/ \\）や制御文字を含めず、短い対象名を指定してください。');
  // 名前は設計書のファイル名になる（例: 受注API-要件定義.md）。題名が日本語なのに英字・ローマ字の名前を渡すと、
  // 人が読んで中身の分からない文書名になるため、日本語の文字（かな・漢字）を含まない名前は文書を作らずに止める。題名にも日本語の文字が無ければ従来どおり。
  if (options.name !== undefined && JAPANESE_TEXT.test(title) && !JAPANESE_TEXT.test(rawName)) {
    throw new Error('Document name: 題名が日本語のため、--name にも日本語の業務名（例: 受注API）を渡すか、--name を省いて題名から付けてください。英字やローマ字の名前（例: orders-api）は文書の名前になるため使えません。');
  }
  // 依頼名の大文字小文字を保つ（「在庫API」）。衝突は大文字小文字を区別せずに検出する。
  const name = rawName.replace(/[^A-Za-z0-9\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  if (!name || name.length > 48 || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) {
    throw new Error('Document name: 意味が分かる48文字以内の日本語の短い業務名（例: 受注API）を --name で指定してください。予約名・記号のみは使用できません。');
  }
  // 旧版（0.8.x）が同じ依頼に付けたファイル名。題名から一意に決まるものだけを照合する。
  // 「売上API」「在庫API」のように英数字だけを残すと同じ名前になる場合は、依頼記録の題名で照合する。
  const legacyNames = /^[A-Za-z0-9-]+$/.test(name) ? [name] : !/[a-z0-9]/i.test(options.name ?? title) ? [`product-${sha256(options.name ?? title).slice(0, 10)}`] : [];
  const tier = intakeTier(options.tier);
  // 番号の割り当てと文書の作成を製品単位で直列にする。同時の依頼は短く待ち、重ならない。
  return withWaitingLock(join(root, "docs/product/intake/.create"),
    () => createIntakeLocked(root, options, { title, summary, name, legacyNames, tier }), { label: '依頼の作成' });
}

// 依頼の段（--tier）。指定が無ければ null（今のまま形 2 の要件定義を作る）。2・3 は形 3 の要件の正本の組を使う。
// 値なし・それ以外の値・重複は、何も作らずに止める。
function intakeTier(value) {
  if (value === undefined) return null;
  if (Array.isArray(value)) throw new Error("intake create の --tier は 1 回だけ指定してください（2 か 3）。");
  if (value === 2 || value === 3 || value === "2" || value === "3") return Number(value);
  throw new Error(`intake create の --tier は 2 か 3 を指定してください（指定が無ければ今の形の要件定義を作ります）: ${value === true ? "値なし" : String(value)}`);
}

// 同じ題名の依頼が既にあるか（大文字小文字・全角半角を区別しない）。--name で別の機能と明示した場合は照合しない。
async function sameTitleIntake(root, title) {
  const key = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  const directory = pathInside(root, 'docs/product/intake');
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const manifest = await readJson(join(directory, entry.name, 'intake.json'));
      if (key(manifest.title) === key(title)) return manifest;
    } catch { /* 読めない依頼記録は照合しない */ }
  }
  return null;
}

// 大文字小文字だけが違う名前も、どのOSでも同じ名前として扱う。
async function existsIgnoringCase(root, relativePath) {
  const absolute = pathInside(root, relativePath);
  if (await exists(absolute)) return true;
  try {
    const target = basename(absolute).toLowerCase();
    return (await readdir(dirname(absolute))).some(entry => entry.toLowerCase() === target);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function productName(root, fallback) {
  try { return cleanInline(JSON.parse(await readFile(join(root, 'product.config.json'), 'utf8')).displayName) || fallback; }
  catch { return fallback; }
}

async function createIntakeLocked(root, options, { title, summary, name, legacyNames, tier = null }) {
  if (options.name === undefined) {
    const previous = await sameTitleIntake(root, title);
    if (previous) throw new Error(`同じ題名の依頼が既にあります（${previous.id}）。続きの依頼なら、その作業記録（${previous.sessionId}）から再開してください。別の機能として作る場合は --name で区別できる名前を指定してください。`);
  }
  const id = `${compactTimestamp()}-${name}`;
  const createdAt = timestamp();
  const sessionId = `${id}-delivery`;
  const workloadSelection = await resolveWorkloads(root, summary, options);
  const capabilities = inferCapabilities(workloadSelection);
  const manifest = {
    schemaVersion: 1,
    id,
    sessionId,
    title,
    summary,
    status: "needs-answers",
    capabilities,
    workloadSelection,
    sources: [],
    questions: questionsFor(capabilities, workloadSelection),
    decisions: [],
    createdAt,
    updatedAt: createdAt,
  };
  // 段 2・3 の依頼は、要件をまとまりの文書（形 3）にし、製品に 1 組の要件の正本を使う。
  const format = tier ? 3 : 2;
  if (tier) manifest.tier = tier;

  // 製品に1つの文書（全体設計・データ設計・環境設計・運用手順）は、既にあれば使い、変更しない。
  const layout = await productDocumentLayout(root, name, { ui: capabilities.ui, interfaces: needsInterfaces(workloadSelection.selectedIds), format });
  const paths = layout.artifacts;
  const sessionPath = `work/sessions/${sessionId}.md`;
  const legacyPaths = legacyNames.flatMap(alias => ['docs/product/requirements', 'docs/product/architecture', 'work/plans'].map(dir => `${dir}/${alias}.md`));
  const createdPaths = layout.created.map(key => paths[`${key}Path`]);
  for (const candidate of [...createdPaths, paths.planPath, sessionPath, ...legacyPaths]) {
    if (await existsIgnoringCase(root, candidate)) throw new Error(`同じ名前の文書が既にあるため、上書きせずに止めました: ${candidate}。続きの依頼なら既存の作業記録から再開し、別の機能なら --name で別の名前を指定してください。`);
  }
  // 形 2: この機能の作業記録・承認・taskは、機能ごとの機能設計を設計の参照にする（全体設計の変更がほかの機能の承認を古くしない）。
  // 形 3: 依頼は設計の文書を作らず、設計の参照を持たない。作業記録の designs: の組で ID ごとの設計の文書に結ぶ。
  if (format === 3) manifest.documentLayout = PER_ID_LAYOUT;
  else manifest.designPath = paths.functionsPath;
  const created = new Set(layout.created);
  // 形 3 では採番の記録（番号の記録.json）を作り、以後の採番は記録の最大も見る。まとまりの文書の受入条件は 1 行で始める。
  const ids = await allocateIds(root, {
    REQ: 1, AC: format === 3 ? 1 : 2, FN: format === 3 ? 0 : 1, TC: format === 3 ? 0 : 1, PLAN: 1, UI: paths.uiPath ? 1 : 0, IF: paths.interfacesPath ? 1 : 0,
    ARC: created.has('architecture') ? 1 : 0, DATA: created.has('data') ? 1 : 0, ENV: created.has('environments') ? 1 : 0, OPS: created.has('runbooks') ? 1 : 0,
  }, { createRecord: format === 3 });
  manifest.documentIds = Object.fromEntries(Object.entries(ids).filter(([, values]) => values.length));
  manifest.artifacts = { ...paths, sessionPath };
  manifest.documentRoles = layout.roles;
  const setPaths = (layout.requirementsSet ?? []).map(entry => entry.path);
  manifest.createdDocuments = [...createdPaths, ...setPaths];
  if (Object.keys(layout.candidates).length) manifest.sharedCandidates = layout.candidates;
  manifest.sources = await collectSources(root, id, optionList(options.source));
  const product = await productName(root, title);
  const documents = await productDocuments(manifest, layout, { name, product, ids });
  const firstRequirement = await firstRequirementDocument(manifest, layout, ids); // 段 2・3: 最初の要求の文書（要求/REQ-NN-<題>.md）
  if (firstRequirement) manifest.createdDocuments.push(firstRequirement.path);
  collectAcceptance({ path: paths.requirementPath, text: documents.requirement }, firstRequirement ? [firstRequirement] : []);
  // 共有の正本は無い物だけを作る（既にある正本は上書きしない）。
  for (const [path, content] of Object.entries(await requirementsSetDocuments(manifest, layout, { product }))) await atomicWrite(join(root, path), content);
  if (format === 3) await (await import("./intake-issues.mjs")).writeIntakeIssues(root, manifest, intakeWork(manifest).humanDecisionTopics);
  for (const [key, content] of Object.entries(documents)) await atomicWrite(join(root, paths[`${key}Path`]), content);
  if (firstRequirement) await atomicWrite(join(root, firstRequirement.path), firstRequirement.text);
  await atomicWrite(join(root, paths.planPath), executionPlan(manifest, layout, name, ids.PLAN[0]));
  await atomicWrite(join(root, sessionPath), localizeNewSession(sessionDocument(manifest, paths.requirementPath, manifest.designPath, paths.planPath)));
  // Publish the manifest last. Its presence is the durable intake commit marker.
  await writeJson(join(root, "docs", "product", "intake", id, "intake.json"), manifest);
  // 作ったもの・既存を使ったもの・複数あって決められないものを分けて示す（既存の共有文書は変更していない）。
  const reused = Object.entries(layout.shared).filter(([, found]) => !found.create && found.paths.length === 1).map(([role, found]) => `${SHARED_LABELS[role]}: ${found.paths[0]}`);
  const notes = [
    ...(reused.length ? [`既存の文書を使いました（変更していません）: ${reused.join('、')}`] : []),
    ...Object.entries(layout.candidates).map(([role, candidates]) => `${SHARED_LABELS[role]}が複数あるため新しく作らず、既存のすべてを参照しました: ${candidates.join('、')}`),
    ...Object.entries(layout.featureDocs).map(([role, docs]) => `旧版の機能ごとの設計書（${docs.join('、')}）はその機能の設計として変更せずに残し、製品全体の${SHARED_LABELS[role]}を新しく作りました。`),
    ...layout.omitted.map(role => `${SHARED_LABELS[role]}は全体の索引で対象外のため作りませんでした。`),
  ];
  // 形 3 は、回答の画面を渡す前に雛形を埋める次の手（requirements-next-steps.mjs）。
  console.log(JSON.stringify({ intake: `docs/product/intake/${id}/intake.json`, session: sessionPath, ...manifest.artifacts, ...(manifest.designPath ? { design: manifest.designPath } : {}), created: manifest.createdDocuments, ...(notes.length ? { notes } : {}), ...(format === 3 ? { next: intakeNextStep(tier) } : {}) }, null, 2));
  return manifest;
}

// 引数の値を 1 つの文字列で取る。無い・値の無い旗は空、同じ旗の繰り返しは断る。
function singleOption(options, key, flag) {
  const value = options?.[key];
  if (value === undefined || value === null || value === true || value === false) return "";
  if (Array.isArray(value)) throw new Error(`${flag} は 1 つだけ指定してください。`);
  return String(value);
}

function routeError(prefix, result) {
  return new Error(`${prefix}: ${result.reason}\n次の手: ${result.next}`);
}

// intake answer の引数を確かめる。台帳を読む前に断るので、どの失敗でも台帳は変わらない。
function answerInput(options) {
  const questionId = cleanInline(singleOption(options, "question", "--question")).toUpperCase();
  const answer = cleanInline(singleOption(options, "answer", "--answer"));
  const via = cleanInline(singleOption(options, "via", "--via")).toLowerCase();
  const actor = cleanInline(singleOption(options, "actor", "--actor"));
  const quote = singleOption(options, "quote", "--quote").trim();
  if (!questionId || !answer) throw new Error(`intake answer には --question と --answer が要ります。${ANSWER_USAGE}`);
  if (!via) throw new Error(`intake answer には経路 --via（chat か agent）が要ります。${ANSWER_USAGE}${HUMAN_ANSWER_RULE}`);
  if (RESERVED_VIAS.includes(via)) throw new Error(`--via ${via} は予約で、今は使えません。${ANSWER_USAGE}`);
  if (!ANSWER_VIAS.includes(via)) throw new Error(`--via は chat か agent です（指定: ${via.slice(0, 40)}）。${ANSWER_USAGE}`);
  if (via === "agent") {
    if (actor && actor !== "agent") {
      throw new Error(`--via agent の答えは actor を agent として記録します。人の名（${actor.slice(0, 40)}）は付けられません。人が会話で言った言葉なら、--via chat --quote "人の言葉そのまま" で記録してください。${HUMAN_ANSWER_RULE}`);
    }
    return { questionId, answer, via, actor: "agent" };
  }
  if (!quote) throw new Error(`--via chat には、人が会話で言った言葉そのままの --quote が要ります。人がまだ答えていなければ、答えの案を人に見せ、人の言葉をもらってから記録してください。${ANSWER_USAGE}`);
  return { questionId, answer, via, actor: actor || DEFAULT_HUMAN_LABEL, quote };
}

export async function answerIntake(root, options) {
  assertNoSecrets(JSON.stringify(options));
  const input = answerInput(options);
  // 人の言葉の照合は台帳の lock の外で行う（会話の記録を読む間、ほかの答えを待たせない）。
  let verified = null;
  if (input.via === "chat") {
    // AI の案の行の照合に、問いの ID と問いの文を使う（lock の外で台帳を読む）。台帳に無い問いは照合の前に断る（lock の中でも確かめ直す）。
    const { manifest } = await resolveIntake(root, options.id);
    const asked = (manifest.questions ?? []).find((item) => String(item.id).toUpperCase() === input.questionId);
    if (!asked) throw new Error(`Question not found: ${input.questionId}`);
    verified = await verifyHumanQuote(root, {
      quote: input.quote, answer: input.answer, questionId: asked.id,
      questionText: typeof asked?.question === "string" ? asked.question : undefined, env: process.env,
    });
    if (!verified.ok) throw routeError("intake answer --via chat を記録できません", verified);
  }
  return withLockedIntake(root, options.id, (record) => answerIntakeLocked(root, input, verified, record));
}

async function answerIntakeLocked(root, input, verified, { path, manifest }) {
  const { questionId, answer, actor } = input;
  const question = manifest.questions.find((item) => item.id.toUpperCase() === questionId);
  if (!question) throw new Error(`Question not found: ${questionId}`);
  // 審判（verdict-contract）が承認済みなら、回答の変更は審判が凍結した要件を変える。何も書かずに止める。
  // approvedVerdictContract は無い・revoked なら null、読めない受領証は例外（fail-closed）。
  if (await approvedVerdictContract(root, manifest.sessionId)) {
    throw new Error(`審判（verdict-contract）が承認済みのため、intake answer はできません（回答を変えると審判が凍結した要件定義が変わります）。${verdictReviseHint(manifest)}`);
  }
  question.status = "answered";
  question.answer = answer;
  question.answeredBy = actor;
  question.answeredAt = timestamp();
  // 経路の欄は答えごとに書き直す（前の答えの照合の記録を残さない）。会話の記録のパスは書かない（依頼記録は commit される）。
  for (const field of ROUTE_FIELDS) delete question[field];
  question.answeredVia = input.via;
  if (input.via === "chat") {
    Object.assign(question, {
      quote: input.quote, humanEntryId: verified.entryId, humanEntryAt: verified.entryAt ?? null,
      quoteSha256: verified.quoteSha256, transcriptSha256: verified.transcriptSha256, answerSource: verified.answerSource, verifiedAt: timestamp(),
    });
  }
  manifest.updatedAt = timestamp();
  const rule = questionRules(manifest);
  manifest.status = manifest.questions.some((item) => rule(item).material && item.status !== "answered")
    ? "needs-answers"
    : "ready-for-approval";
  if (manifest.approval) {
    const approvalPath = join(root, "work", "approvals", manifest.sessionId, "product-intent.json");
    const previous = await readJson(approvalPath);
    await writeJson(approvalPath, { ...previous, decision: "revoked", revokedAt: manifest.updatedAt, reason: "Intake answer changed after approval." });
    manifest.approvalHistory = [...(manifest.approvalHistory ?? []), manifest.approval];
    delete manifest.approval;
  }
  await updateArtifacts(root, manifest, false);
  await writeJson(path, manifest);
  await refreshFormThreeViews(root, manifest);
  console.log(JSON.stringify({ id: manifest.id, status: manifest.status, answered: questionId, via: input.via }, null, 2));
  return manifest;
}

// 形 3（段 2・3）の依頼で、まとまりの文書（台帳）を書いた後に表示/ を作り直す（取り込みと同じ。人が古い表示を見ないため。
// 承認の前の表示の古さ）。形 2 の依頼は何もしない。requirements-approval.mjs は表示の道具を読むので、ここで初めて読む。
async function refreshFormThreeViews(root, manifest) {
  if (manifest.tier !== 2 && manifest.tier !== 3) return;
  if (!await isUnitRequirementFile(root, manifest.artifacts?.requirementPath)) return;
  const requirementsApproval = await import("./requirements-approval.mjs");
  await requirementsApproval.refreshRequirementViews(root, { tier: manifest.tier });
}

// 後から足す問いの分類の既定（受入条件の解析器が台帳の見出し「### Q-NN category」で認める形）。
const ADDED_QUESTION_CATEGORY = "follow-up";
const QUESTION_CATEGORY = /^[a-z]+(?:-[a-z]+)*$/;
const QUESTION_OWNERS = { human: "human-decision", agent: "agent-investigation" };
const ISSUE_ID = /^ISS-\d+$/;

/**
 * 依頼の質問台帳に問いを後から足す。番号は依頼の作成と同じロックの中で、製品の文書の採番（allocateIds の Q。固定の問いと重ならない
 * Q-501 から）で配る。台帳の形は作成時の問いと同じ（{ id, question, material, category, resolutionOwner, status, answer }）で、
 * 要件の文書の質問台帳（### Q-NN category）も今の描き直しで足す。答えは今の intake answer の経路のまま記録する。
 * - owner: human（既定。人の判断の問い。--via chat の人の言葉でなければ承認しない）か agent（AI の調査の問い）。
 * - issue: 形 3（段 2・3）の依頼だけ。正本の未決の一覧の ISS-NN と結ぶ。
 * 審判（verdict-contract）が承認済みなら断る。product-intent が承認済みなら、答えを変えた時と同じく受領証を revoked にし、答え待ちに戻す。
 * @param {string} root
 * @param {{ id: string, question: string, owner?: 'human'|'agent', issue?: string, category?: string }} options
 */
export async function addIntakeQuestion(root, options = {}) {
  assertNoSecrets(JSON.stringify(options));
  const question = cleanInline(singleOption(options, "question", "--question"));
  if (!question) throw new Error("問いを足すには、問いの文（question）が要ります。");
  const ownerName = cleanInline(singleOption(options, "owner", "--owner")).toLowerCase() || "human";
  if (!Object.hasOwn(QUESTION_OWNERS, ownerName)) throw new Error(`問いの答える側（owner）は human か agent です（指定: ${ownerName.slice(0, 40)}）。`);
  const category = cleanInline(singleOption(options, "category", "--category")) || ADDED_QUESTION_CATEGORY;
  if (!QUESTION_CATEGORY.test(category)) throw new Error(`問いの分類（category）は英小文字とハイフンの語（例: ${ADDED_QUESTION_CATEGORY}）です（指定: ${category.slice(0, 40)}）。`);
  const issue = cleanInline(singleOption(options, "issue", "--issue")).toUpperCase();
  if (issue && !ISSUE_ID.test(issue)) throw new Error(`結ぶ未決（issue）は ISS-数字 の形です（指定: ${issue.slice(0, 40)}）。`);
  await resolveIntake(root, options.id);
  return withWaitingLock(join(root, "docs/product/intake/.create"),
    () => withLockedIntake(root, options.id, (record) => addIntakeQuestionLocked(root, { question, ownerName, category, issue }, record)), { label: '依頼の作成' });
}

async function addIntakeQuestionLocked(root, input, { path, manifest }) {
  if (await approvedVerdictContract(root, manifest.sessionId)) {
    throw new Error(`審判（verdict-contract）が承認済みのため、問いを足せません（問いを足すと審判が凍結した要件定義が変わります）。${verdictReviseHint(manifest)}`);
  }
  if (input.issue) {
    if (manifest.tier !== 2 && manifest.tier !== 3) throw new Error("未決（ISS）と結ぶ問いは、形 3（段 2・3）の依頼だけで足せます。");
    const { readRequirementSet } = await import("./requirements-model.mjs");
    const model = await readRequirementSet(pathInside(root, "docs/product/requirements"));
    if (!model.issues.some((item) => item.id === input.issue)) throw new Error(`結ぶ未決 ${input.issue} が、正本の未決の一覧（docs/product/requirements/30-未決.md）にありません。`);
  }
  const [id] = (await allocateIds(root, { Q: 1 })).Q;
  if (manifest.questions.some((item) => String(item.id).toUpperCase() === id)) throw new Error(`配った問いの番号 ${id} が台帳の問いと重なります。台帳と文書の番号を確かめてください。`);
  const added = {
    id, question: input.question, material: true, category: input.category, resolutionOwner: QUESTION_OWNERS[input.ownerName],
    status: "open", answer: null, addedAt: timestamp(), ...(input.issue ? { issue: input.issue } : {}),
  };
  manifest.questions.push(added);
  manifest.updatedAt = timestamp();
  manifest.status = "needs-answers";
  if (manifest.approval) {
    const approvalPath = join(root, "work", "approvals", manifest.sessionId, "product-intent.json");
    const previous = await readJson(approvalPath);
    await writeJson(approvalPath, { ...previous, decision: "revoked", revokedAt: manifest.updatedAt, reason: "Intake question added after approval." });
    manifest.approvalHistory = [...(manifest.approvalHistory ?? []), manifest.approval];
    delete manifest.approval;
  }
  await updateArtifacts(root, manifest, false);
  await writeJson(path, manifest);
  await refreshFormThreeViews(root, manifest);
  console.log(JSON.stringify({ id: manifest.id, status: manifest.status, added: id, owner: input.ownerName, ...(input.issue ? { issue: input.issue } : {}) }, null, 2));
  return { manifest, question: added };
}

// intake approve の引数を確かめる。台帳を読む前に断る。
function approveInput(options) {
  const via = cleanInline(singleOption(options, "via", "--via")).toLowerCase();
  const actor = cleanInline(singleOption(options, "actor", "--actor"));
  const evidence = cleanInline(singleOption(options, "evidence", "--evidence"));
  const quote = singleOption(options, "quote", "--quote").trim();
  const receipt = cleanInline(singleOption(options, "board_receipt", "--board-receipt") || singleOption(options, "boardReceipt", "--board-receipt"));
  if (!via) throw new Error(`intake approve には経路 --via（chat か board）が要ります。${APPROVE_USAGE}`);
  if (via === "screen") throw new Error(`--via screen は予約で、今は使えません。${APPROVE_USAGE}`);
  if (!APPROVE_VIAS.includes(via)) throw new Error(`intake approve の --via は chat か board です（指定: ${via.slice(0, 40)}）。${APPROVE_USAGE}`);
  if (via === "chat" && !quote) throw new Error(`--via chat には、人が会話で言った承認の言葉そのままの --quote が要ります。人がまだ承認していなければ、要件を人に見せて承認の言葉をもらってください。${APPROVE_USAGE}`);
  if (via === "board" && !receipt) throw new Error(`--via board は board のボタンの押下だけが使う経路で、board の受領（--board-receipt）がありません。人が会話で承認した時は --via chat --quote "人の承認の言葉そのまま" で記録してください。`);
  if (via === "board" && !BOARD_DECISION_ID.test(receipt)) throw new Error("board の受領（--board-receipt）の形が正しくありません。board のボタンからやり直してください。");
  return { via, actor: actor || DEFAULT_HUMAN_LABEL, evidence, quote, receipt };
}

// board のサーバーが人のボタンの押下ごとに書く使い捨ての受領。推測できない id のファイル名で、10 分で失効し、使ったら消す。
// 依頼の承認（intake approve）は gate が product-intent で intakeId を持つ。関門の承認（approval create --via board）は
// intakeId を持たず、頁の版（pageVersion）と項目ごとの答え（checks）を持つ。本番への反映は、頁を作った時の HEAD（gitHead。読めなければ null）も持つ。
export async function writeBoardDecision(root, { gate = "product-intent", intakeId, session, pageVersion, checks, gitHead, now = new Date() }) {
  const id = randomBytes(16).toString("hex");
  await writeJson(pathInside(root, `${BOARD_DECISIONS_DIRECTORY}/${id}.json`, "board decision"),
    { schemaVersion: 1, gate, intakeId, session, pageVersion, checks, gitHead, createdAt: now.toISOString() });
  return id;
}

// 関門の承認（approval create --via board）の受領を確かめる（消さない）。在る・形が合う・依頼の受領でない・gate と作業記録が合う・
// 頁の版と項目の答えがある・（本番への反映は）出す版の HEAD の欄がある・10 分以内の時だけ通り、{ createdAt, pageVersion, checks, gitHead } を返す。
// gitHead は 40 桁か 64 桁の commit か null（git が読めない案件）。本番への反映の時は欄そのものが要る。期限切れの受領は消してから断る。
// 消すのは承認を書く直前（removeGateBoardDecision）。途中の検査で断った時に受領を使い切らない。
export async function readGateBoardDecision(root, id, { gate, session, now = new Date() }) {
  const fail = (reason) => new Error(`board の受領を使えません: ${reason}次の手: board の判断の頁で確かめ直し、承認のボタンを押し直してください（--via board は board のボタンの押下だけが使います）。`);
  if (!BOARD_DECISION_ID.test(String(id ?? ""))) throw fail("受領の形が正しくありません。");
  const file = pathInside(root, `${BOARD_DECISIONS_DIRECTORY}/${id}.json`, "board decision");
  let value;
  try { value = JSON.parse(await readFile(file, "utf8")); } catch { throw fail("受領が見つからないか読めません（使い済み・期限切れで消えた物を含む）。"); }
  if (value?.schemaVersion !== 1 || value.intakeId !== undefined || value.gate !== gate || value.session !== session) {
    throw fail(`受領がこの作業記録（${session}）の関門（${gate}）の物ではありません。`);
  }
  if (typeof value.pageVersion !== "string" || !/^[a-f0-9]{64}$/.test(value.pageVersion)) throw fail("受領に頁の版がありません。");
  const checks = gateChecks(value.checks);
  if (!checks) throw fail("受領の項目ごとの答え（checks）の形が正しくありません。");
  if (value.gitHead !== undefined && value.gitHead !== null && !(typeof value.gitHead === "string" && BOARD_GIT_HEAD.test(value.gitHead))) throw fail("受領の出す版の HEAD（gitHead）の形が正しくありません。");
  if (gate === "production-deploy" && value.gitHead === undefined) throw fail("受領に出す版の HEAD（gitHead）がありません。");
  const createdAt = Date.parse(value.createdAt);
  if (!Number.isFinite(createdAt) || createdAt > now.getTime() + BOARD_DECISION_SKEW_MS || now.getTime() - createdAt > BOARD_DECISION_MAX_AGE_MS) {
    await unlink(file).catch(() => {});
    throw fail("受領の期限（10 分）が切れています。");
  }
  return { createdAt: value.createdAt, pageVersion: value.pageVersion, checks, gitHead: value.gitHead ?? null };
}

// 受領を消す。消せなければ（先に使われた）失敗。
export async function removeGateBoardDecision(root, id) {
  const file = pathInside(root, `${BOARD_DECISIONS_DIRECTORY}/${id}.json`, "board decision");
  try { await unlink(file); } catch { throw new Error("board の受領を使えません: 受領は既に使われました。次の手: board の判断の頁で確かめ直し、承認のボタンを押し直してください。"); }
}

// 項目ごとの答え。[{ id, answer, note? }] の形だけを写す（ほかの欄は捨てる）。形が違えば null。
function gateChecks(value) {
  if (!Array.isArray(value) || value.length > 500) return null;
  const checks = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    if (typeof item.id !== "string" || !item.id.trim() || item.id.length > 200) return null;
    if (typeof item.answer !== "string" || !item.answer.trim() || item.answer.length > 200) return null;
    if (item.note !== undefined && (typeof item.note !== "string" || item.note.length > 4000)) return null;
    checks.push({ id: item.id, answer: item.answer, ...(item.note !== undefined ? { note: item.note } : {}) });
  }
  return checks;
}

// 受領を確かめて消す。在る・形が合う・gate と依頼と作業記録が合う・10 分以内の時だけ通る。消せなければ（先に使われた）失敗。
async function consumeBoardDecision(root, id, manifest, now = new Date()) {
  const file = pathInside(root, `${BOARD_DECISIONS_DIRECTORY}/${id}.json`, "board decision");
  const fail = (reason) => new Error(`board の受領を使えません: ${reason}次の手: board の画面でボタンを押し直してください（--via board は board のボタンの押下だけが使います）。`);
  let value;
  try { value = JSON.parse(await readFile(file, "utf8")); } catch { throw fail("受領が見つからないか読めません（使い済み・期限切れで消えた物を含む）。"); }
  const createdAt = Date.parse(value?.createdAt);
  if (value?.schemaVersion !== 1 || value.gate !== "product-intent" || value.intakeId !== manifest.id || (value.session !== undefined && value.session !== manifest.sessionId)) {
    throw fail("受領がこの依頼の作るものの決定の物ではありません。");
  }
  if (!Number.isFinite(createdAt) || createdAt > now.getTime() + BOARD_DECISION_SKEW_MS || now.getTime() - createdAt > BOARD_DECISION_MAX_AGE_MS) {
    await unlink(file).catch(() => {});
    throw fail("受領の期限（10 分）が切れています。");
  }
  try { await unlink(file); } catch { throw fail("受領は既に使われました。"); }
  return { createdAt: value.createdAt };
}

function humanQuestionsError(questions) {
  const ids = questions.map((item) => item.id).join(", ");
  return new Error([
    `人に聞く問い: ${ids}`,
    `次の手: AI の案をまとめて人に見せ、人の言葉をもらってから、その原文で intake answer --id ID --question 問い --answer "答え" --via chat --quote "人の言葉そのまま" で 1 問ずつ記録してください（案を 1 行ずつ「Q-20 の案: 答えの文」の形で見せれば、人の 1 回の了承で、見せた案のそれぞれを記録できます）。人に聞かずに AI が埋めないでください。`,
    `理由: これらは人の判断の問い（resolutionOwner: human-decision）で、答えが人の経路（--via chat）で記録されていません（AI の案（--via agent）か、経路の無い答え）。${HUMAN_ANSWER_RULE}`,
  ].join("\n"));
}

function reaskError(failures) {
  const ids = [...new Set(failures.map(({ question }) => question.id))].join(", ");
  const first = failures[0].result;
  const detail = first.code === "autonomous" ? first.reason : `${first.reason}${first.causeReason ? `（${first.causeReason}）` : ""}`;
  const next = first.code === "autonomous" ? first.next
    : "前の答えをまとめて案として人に見せ、人の 1 回の了承をもらって、その原文で intake answer --via chat --quote \"人の言葉そのまま\" で記録し直してください（案は 1 行ずつ「Q-20 の案: 答えの文」の形で、問いの ID を添えて見せます）。";
  return new Error([`人に聞き直す問い: ${ids}`, `次の手: ${next}`, `理由: ${detail}`].join("\n"));
}

// 承認の言葉は、記録した chat の答えのうち最も新しい発言より後（同じ発言は可）に人が言った言葉でなければ断る
// （最初の依頼文など、答えより前の発言を承認の言葉として引かない）。時刻の無い答えは比べない。
// 比べる答えがあるのに承認の言葉の時刻が読めない時は、後の発言かを確かめられないので断る。
function assertApprovalAfterAnswers(verified, answers) {
  let latest = null;
  for (const item of answers) {
    const at = Date.parse(item.entryAt);
    if (Number.isFinite(at) && (!latest || at > latest.at)) latest = { at, entryId: item.entryId };
  }
  if (!latest || verified.entryId === latest.entryId) return;
  const at = Date.parse(verified.entryAt);
  if (!Number.isFinite(at)) {
    throw new Error([
      "intake approve --via chat の承認の言葉を記録できません: 承認の言葉の時刻を会話の記録から読めません（記録した答えの後の発言かを確かめられません）。",
      "次の手: 答えの記録の後に、人に承認の言葉をもう一度言ってもらい、その言葉を引いてください。",
    ].join("\n"));
  }
  if (at >= latest.at) return;
  throw new Error([
    "intake approve --via chat の承認の言葉を記録できません: 引いた言葉は、記録した答えより前の人の発言です。",
    "次の手: 承認の言葉は、答えの記録の後に人が言った言葉を引いてください。",
  ].join("\n"));
}

export async function approveIntake(root, options) {
  assertNoSecrets(JSON.stringify(options));
  const input = approveInput(options);
  return withLockedIntake(root, options.id, (record) => approveIntakeLocked(root, input, record));
}

// 要件の文書が形 3 のまとまりの文書か（docs/product/requirements/ の直下で、front matter が doc_format: 3 かつ part: まとまり）。
// 読めない・案件の外のパスは形 3 でないと見る。
const UNIT_REQUIREMENT_DIRECTORY = "docs/product/requirements/";
async function isUnitRequirementFile(root, requirementPath) {
  const path = String(requirementPath ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
  if (!path.startsWith(UNIT_REQUIREMENT_DIRECTORY) || path.slice(UNIT_REQUIREMENT_DIRECTORY.length).includes("/") || !/\.md$/i.test(path)) return false;
  try {
    const text = await readFile(pathInside(root, path), "utf8");
    return documentFormat(text) === 3 && frontMatterValue(text, "part") === "まとまり";
  } catch { return false; }
}

// 段 2・3 の依頼（要件がまとまりの文書）の時だけ、要件の承認のモジュールを読んで返す（形 2 は null）。
// 形 3 かは、依頼記録の段（tier）と要件の実ファイルの両方で決め、食い違えば断る（依頼記録の tier を消す・変えるだけで、
// まとまりの承認の止めと取り出しの固定を抜けない）。
async function formThreeApproval(root, manifest) {
  const requirementPath = String(manifest.artifacts?.requirementPath ?? "");
  const hasTier = manifest.tier !== undefined && manifest.tier !== null;
  const tierForm3 = manifest.tier === 2 || manifest.tier === 3;
  if (hasTier && !tierForm3) {
    throw new Error(`依頼記録（intake.json）の段（tier: ${cleanInline(String(manifest.tier)).slice(0, 20)}）は 2 か 3 だけです。依頼記録の tier を git で戻してください。承認しません。`);
  }
  const fileForm3 = await isUnitRequirementFile(root, requirementPath);
  if (tierForm3 && !fileForm3) {
    throw new Error(`依頼記録の段は ${manifest.tier}（形 3 の要件）ですが、要件の文書 ${requirementPath || "(無し)"} が形 3 のまとまりの文書（${UNIT_REQUIREMENT_DIRECTORY} の直下で、front matter が doc_format: 3・part: まとまり）ではありません。要件の文書の front matter か依頼記録の要件のパスを git で戻してください。承認しません。`);
  }
  if (!tierForm3 && fileForm3) {
    throw new Error(`要件の文書 ${requirementPath} は形 3 のまとまりの文書ですが、依頼記録（intake.json）に段（tier: 2 か 3）がありません。依頼記録の tier を git で戻してください（段が無いと、まとまりの承認の止めと取り出しの固定を通りません）。承認しません。`);
  }
  return tierForm3 ? import("./requirements-approval.mjs") : null;
}

// 答えが「未定」「分からない」「未確認」（前後の空白と末尾の句点は許す）の問い。承認を止めず、承認の前に数と ID を知らせる。
// 語は回答の記録の点検・取り込みと共有の定数（requirements-answer-words.mjs。決まっていない答えの文言）。
const UNDECIDED_ANSWERS = new Set(UNDECIDED_ANSWER_TERMS);
export function undecidedAnswers(questions) {
  const normalized = (text) => cleanInline(String(text ?? "")).normalize("NFKC").replace(/[。．.]+$/u, "").trim();
  return (Array.isArray(questions) ? questions : [])
    .filter((item) => item?.status === "answered" && UNDECIDED_ANSWERS.has(normalized(item.answer)))
    .map((item) => item.id);
}

async function approveIntakeLocked(root, input, { path, manifest }) {
  const { actor } = input;
  // 人の判断の問いか・重要かは、保存された欄ではなく作成時と同じ規則から決め直す（台帳の格下げで止めを抜けない）。
  const rule = questionRules(manifest);
  // 問いを台帳から消す・番号を変えると決め直しの外に出るので、番号の形と、必ず作られる人の判断の問いが揃っているかを先に確かめる。
  assertQuestionLedger(manifest, rule);
  // 答えが未定の問いは未決として数え、承認の前に知らせる（止めない。stdout は受領証のパスだけのまま）。
  const undecided = undecidedAnswers(manifest.questions);
  if (undecided.length) process.stderr.write(`知らせ: 答えが「未定」「分からない」「未確認」の問いが ${undecided.length} 件あります（${undecided.join(", ")}）。未決として残り、承認しても決まりません。決まったら intake answer で答え直してください。\n`);
  // 形 3 の依頼の人の問いは、照合の通った画面からの取り込みに、その問いの未決への答える人の決まった答えがあれば答えたと数える
  // （intake answer は要らない。未決の行の状態だけを「決定」に書き換えても数えない）。
  const screen = await (await import("./intake-issues.mjs")).screenAnsweredQuestions(root, manifest);
  const onScreen = (item) => rule(item).humanDecision && item.status !== "answered" && screen.has(item.id);
  const open = manifest.questions.filter((item) => rule(item).material && item.status !== "answered" && !onScreen(item));
  if (open.length) throw new Error(`Cannot approve while material questions are open: ${open.map((item) => item.id).join(", ")}`);
  // 人の判断の問いは、人の経路（chat か画面の取り込み）の答えでなければ承認しない。AI の案（agent）と経路の無い答え（0.19.0 まで）は人に聞く。
  const unrouted = manifest.questions.filter((item) => rule(item).material && rule(item).humanDecision && item.answeredVia !== "chat" && !onScreen(item));
  if (unrouted.length) throw humanQuestionsError(unrouted);
  // 段 2・3 の依頼（要件がまとまりの文書）は、まとまりの承認を止める物が残っていれば承認しない（board の受領を使う前に確かめる）。
  // 形 2 の依頼（tier が無く、要件の文書も形 3 のまとまりでない）は通らない。requirements-approval.mjs は表示の道具を読むので、ここで初めて読む。
  const requirementsApproval = await formThreeApproval(root, manifest);
  if (requirementsApproval) {
    const status = await requirementsApproval.requirementApprovalStatus(root, manifest.artifacts.requirementPath);
    if (!status.canApprove) {
      throw new Error([
        `要件のまとまり「${status.unit}」に、承認を止める物が残っています: ${status.reasons.join("。")}。`,
        ...status.nextSteps.map((step) => `次の手: ${step}。`),
        "承認の 1 枚（docs/product/requirements/表示/承認の1枚-*.md）に中身があります。",
      ].join("\n"));
    }
    // 人が見る承認の 1 枚が無いか、今の正本から作った物と違えば断る（人が古い 1 枚を見て承認しない。黙って作り直して通さない）。
    const freshness = await requirementsApproval.approvalSheetFreshness(root, manifest.artifacts.requirementPath, { tier: manifest.tier });
    if (freshness.state !== "same") {
      throw new Error([
        `要件のまとまり「${freshness.unit}」の承認の 1 枚（${freshness.path}）が${freshness.state === "missing" ? "ありません" : "今の正本から作った物と違います（表示が古い）"}。承認しません。`,
        `次の手: ${requirementsApproval.NEXT_STEPS.staleSheet}。`,
      ].join("\n"));
    }
    // 前の承認（取り消された物も）が固定した取り出しから変わった ID は、変更の記録の「触れる ID」に書いてから承認を取り直す
    // （承認を取り直しても、変わった ID の記録が残るようにする）。
    const previous = await requirementsApproval.previousApprovalScopeStatus(root, manifest.sessionId);
    if (previous?.unrecorded.length) {
      throw new Error([
        `前の承認の後に変わった ID が、変更の記録にありません。変更の記録に触れた ID を書いてから承認を取り直してください: ${previous.unrecorded.join("、")}。`,
        `次の手: ${requirementsApproval.NEXT_STEPS.unrecorded}。`,
      ].join("\n"));
    }
  }
  // 記録済みの chat の答えを、台帳の識別子と原文で、答えを記録した会話の記録と照らし直す（台帳の書き換えだけでは通らない）。照らし直せなければ断る。
  // 照らす記録は答えの時に残した会話の記録の識別（transcriptSha256）で選ぶので、場所の新しさは問わない（board のボタンは hook を経ない）。
  const failures = [], checked = new Map();
  for (const question of manifest.questions.filter((item) => item.answeredVia === "chat")) {
    const result = await reverifyHumanQuote(root, {
      entryId: question.humanEntryId, quote: question.quote, answer: question.answer, questionId: question.id,
      questionText: typeof question.question === "string" ? question.question : undefined, transcriptSha256: question.transcriptSha256, env: process.env,
    });
    if (result.ok) checked.set(question.id, { ...result, verifiedAt: timestamp() });
    else failures.push({ question, result });
  }
  if (failures.length) throw reaskError(failures);
  // 承認そのものの経路。
  let route;
  if (input.via === "chat") {
    const verified = await verifyHumanQuote(root, { quote: input.quote, env: process.env });
    if (!verified.ok) throw routeError("intake approve --via chat の承認の言葉を照合できません", verified);
    assertApprovalAfterAnswers(verified, [...checked.values()]);
    route = { via: "chat", quote: input.quote, entryId: verified.entryId, entryAt: verified.entryAt ?? null, quoteSha256: verified.quoteSha256, verifiedAt: timestamp() };
  } else {
    const consumed = await consumeBoardDecision(root, input.receipt, manifest);
    route = { via: "board", boardReceipt: input.receipt, boardReceiptCreatedAt: consumed.createdAt };
  }
  const humanDecisions = manifest.questions.filter((item) => rule(item).humanDecision && (item.status === "answered" || onScreen(item))).map((item) => {
    if (onScreen(item)) return { question: item.id, via: "screen" };
    const check = checked.get(item.id);
    // answerSource: human は人が言った言葉、assistant は AI が見せた案への人の了承。
    return check ? { question: item.id, via: "chat", entryId: check.entryId, quoteSha256: check.quoteSha256, ...(typeof check.answerSource === "string" ? { answerSource: check.answerSource } : {}), verifiedAt: check.verifiedAt }
      : { question: item.id, via: item.answeredVia ?? "none" };
  });
  // 受領証の evidence は空にしない。--evidence が無ければ、chat は人の承認の言葉、board は受領の id を書く。
  const evidence = input.evidence || (input.via === "chat" ? `会話の人の言葉: ${cleanInline(input.quote)}` : `board のボタンの受領: ${input.receipt}`);
  // 台帳は道具が依頼記録から描き直す部分なので、描き直した台帳で検査する。本文は書かれたとおりに検査する。
  await readRequirementAcceptance(root, manifest.artifacts.requirementPath, { text: withAnswerLedger(await readFile(pathInside(root, manifest.artifacts.requirementPath), "utf8"), manifest.questions) });
  // 審判（verdict-contract）が承認済みなら、session の gate を保ち、審判が凍結した要件・ベンチマークを変える approve は拒否する。
  const verdictReceipt = await approvedVerdictContract(root, manifest.sessionId);
  manifest.status = "accepted";
  manifest.updatedAt = timestamp();
  manifest.approval = { actor, evidence, decidedAt: manifest.updatedAt, via: route.via };
  const pending = await renderArtifacts(root, manifest, true, { keepGate: Boolean(verdictReceipt) });
  if (verdictReceipt) {
    // 検査は書き込みの前に全部済ませる。拒否する時は文書・依頼記録・product-intent の受領証のどれも書かない。
    const frozen = new Set([manifest.artifacts.requirementPath, manifest.artifacts.benchmarkPath, ...Object.keys(verdictReceipt.artifactHashes ?? {})].filter(Boolean));
    const blocked = pending.filter((entry) => entry.changed && frozen.has(entry.relativePath)).map((entry) => entry.relativePath);
    if (blocked.length) throw new Error(`審判（verdict-contract）が承認済みのため、審判が凍結した文書を書き換える intake approve はできません（変わる文書: ${blocked.join("、")}）。${verdictReviseHint(manifest)}`);
  }
  await writeArtifacts(pending);
  const artifactHashes = {};
  // 承認は、この機能の要件と設計の参照（機能設計、旧版は機能ごとの設計書）に結び付ける。製品に1つの全体設計は含めない。
  // 依頼記録にベンチマーク（要件定義の一部）があれば、それも固定する。旧形式の依頼は 2 件のまま。表の中身はここでは検査しない。
  // 形 3 のまとまりの文書に結ぶ要求の文書（受入条件を持つ）も固定する（承認の後に書き換える・足すと承認が古くなる）。
  const linkedDocuments = await linkedRequirementDocuments(root, manifest.artifacts.requirementPath);
  for (const relativePath of [manifest.artifacts.requirementPath, ...linkedDocuments, designPath(manifest), manifest.artifacts.benchmarkPath].filter(Boolean)) {
    artifactHashes[relativePath] = sha256(await readFile(pathInside(root, relativePath)));
  }
  manifest.approval.artifactHashes = artifactHashes;
  // 段 2・3: 共有の正本のうち、まとまりの ID から関係をたどった行の取り出しの指紋と、まとまりの文書の行の指紋（unitRows）
  // （要件の承認の点検だけが照らし合わせる別の欄）。
  const requirementScopes = requirementsApproval ? [await requirementsApproval.readRequirementScopeDigest(root, manifest.artifacts.requirementPath)] : null;
  if (requirementScopes) manifest.approval.requirementScopes = requirementScopes;
  const approvalPath = join(root, "work", "approvals", manifest.sessionId, "product-intent.json");
  await writeJson(approvalPath, {
    schemaVersion: 1,
    sessionId: manifest.sessionId,
    gate: "product-intent",
    decision: "approved",
    actor,
    evidence,
    decidedAt: manifest.updatedAt,
    artifactHashes,
    provenance: "human-decision-record; local actor labels are not authentication",
    // 承認の経路と原文、人の判断の問いごとの経路と照合の結果。本人確認ではない（会話の記録・board の受領との照合の記録）。
    route,
    humanDecisions,
    ...(requirementScopes ? { requirementScopes } : {}),
  });
  await writeJson(path, manifest);
  // 承認でまとまりの文書（台帳）を書いたので、表示を作り直す（取り込みと同じ。承認の前の表示の古さ）。
  if (requirementsApproval) await requirementsApproval.refreshRequirementViews(root, { tier: manifest.tier });
  console.log(repoRelative(root, approvalPath));
  return manifest;
}

// 最初の開始の印から最後の終わりの印まで（貪欲一致）。台帳は要件定義の末尾に道具が書く部分で、終わりの印より後ろに
// 印が来るのは、0.13.0 までの道具が回答の中の終わりの印で置換を切って重ねた残骸だけ。最後の印まで取れば 1 回の描き直しで 1 つに戻る。
const LEDGER_BLOCK = /<!-- intake-answers:start -->[\s\S]*<!-- intake-answers:end -->/;
// 台帳に写す文の HTML コメントの印を退避する。回答の中の「<!-- intake-answers:end -->」で台帳の置換が切れて
// 残りが重なったり、「<!-- AC-99 -->」が隠れたコメントになったりしないように。他の HTML や $& は原文のまま写す。
const escapeCommentMarks = (text) => String(text).replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;");
// 要件定義の末尾の質問台帳。質問と回答は「質問: 」「回答: 」で始まる行に写す。回答は利用者の自由な文なので、
// 素の行に置くと「AC-01: …」が受入条件の定義に、「## …」が見出しに、「```」がコードの囲みに読まれ、承認が止まる。
// 行頭を固定すれば、受入条件の検証器（acceptance.mjs）を緩めずに、回答が文書の構造にならない。
// legacy: 0.13.0 までの形（質問と回答を素の行で書く。退避もしない）。審判が承認済みの session の台帳を保つ判定にだけ使う。
function answerLedger(questions, { legacy = false } = {}) {
  const line = (label, text) => (legacy ? text : `${label}: ${escapeCommentMarks(text)}`);
  const answers = questions.map((q) => `### ${q.id} ${q.category}\n\n${line("質問", q.question)}\n\n${line("回答", q.answer ?? "未回答（実装前に要確認）")}\n`).join("\n");
  return `<!-- intake-answers:start -->\n## 確認済みの回答 — 正本の質問台帳\n\n${answers}\n<!-- intake-answers:end -->`;
}
// 要件定義の台帳を今の回答で描き直した文を返す（台帳が無ければ末尾に足す）。
// keepLegacy: 審判（verdict-contract）が承認済みの session では回答を変えられないので、0.13.0 までの形の台帳が今の回答と
// ちょうど一致するならそのまま残す（形の変更だけで審判が凍結した要件の bytes を変えない）。一致しなければ今の形に描き直す。
function withAnswerLedger(content, questions, { keepLegacy = false } = {}) {
  const current = content.match(LEDGER_BLOCK)?.[0];
  const block = keepLegacy && current === answerLedger(questions, { legacy: true }) ? current : answerLedger(questions);
  return current !== undefined ? content.replace(LEDGER_BLOCK, () => block) : `${content}\n${block}\n`;
}

// 依頼の文書を描き直した結果を返す（書かない）。`updated` 以外が今のファイルと同じなら changed: false で、`updated` も変えない（冪等）。
// keepGate: 審判（verdict-contract）が承認済みの session では、session の gate / gate_status / phase を書き換えない。
async function renderArtifacts(root, manifest, approved, { keepGate = false } = {}) {
  const sessionFields = keepGate ? {} : { gate: "product-intent", gate_status: approved ? "approved" : "pending", phase: approved ? (manifest.capabilities.ui ? "mock" : "design") : "define" };
  const entries = [
    [manifest.artifacts.requirementPath, { status: approved ? "accepted" : "draft" }],
    [manifest.artifacts.sessionPath, sessionFields],
    [manifest.artifacts.planPath, { status: approved ? "ready" : "blocked-on-intent" }],
    ...(manifest.artifacts.benchmarkPath ? [[manifest.artifacts.benchmarkPath, { status: approved ? "accepted" : "draft" }]] : []),
  ];
  const pending = [];
  for (const [relativePath, fields] of entries) {
    const artifact = pathInside(root, relativePath);
    const original = await readFile(artifact, "utf8");
    let content = original;
    for (const [key, value] of Object.entries(fields)) content = replaceFrontmatterField(content, key, value);
    if (relativePath === manifest.artifacts.requirementPath) {
      content = withAnswerLedger(content, manifest.questions, { keepLegacy: keepGate });
      content = content.replace(/- \[[ x]\] \*\*(Q-\d+)/g, (match, id) => `- [${manifest.questions.find((q) => q.id === id)?.status === "answered" ? "x" : " "}] **${id}`);
    }
    const changed = content !== original;
    if (changed) content = replaceFrontmatterField(content, "updated", manifest.updatedAt);
    if (approved && relativePath === manifest.artifacts.requirementPath) await readRequirementAcceptance(root, relativePath, { text: content });
    pending.push({ relativePath, artifact, content, changed });
  }
  return pending;
}

// Validate the final rendered requirement before changing any artifact.
async function writeArtifacts(pending) {
  for (const { artifact, content, changed } of pending) if (changed) await atomicWrite(artifact, content);
}

async function updateArtifacts(root, manifest, approved) {
  await writeArtifacts(await renderArtifacts(root, manifest, approved));
}

const verdictReviseHint = (manifest) => `先に node tools/harness.mjs verdict revise --session ${manifest.sessionId} --reason "<理由>" で審判の承認を取り消してから、やり直してください（取り消すと審判を作り直し、人の承認を取り直すことになります）。`;

export async function showIntake(root, options) {
  const { manifest } = await resolveIntake(root, options.id);
  console.log(JSON.stringify({...manifest,work:intakeWork(manifest)}, null, 2));
  return manifest;
}
