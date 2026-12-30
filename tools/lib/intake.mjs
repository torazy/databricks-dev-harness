import { copyFile, mkdir, readFile, readdir, stat, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, dirname, extname, join, posix } from "node:path";
import { resolveWorkloads } from "./workloads.mjs";
import { verifyHumanQuote, verifyHumanQuotes, reverifyHumanQuote, unquotedSentences } from "./human-route.mjs";
import { markRecordedAnswers, reopenRecordedAnswers } from "./decision-ledger.mjs";
import { ANSWER_JSON_HINT, parseAnswerRows, readIntakeJsonFile, removeAnswerFile } from "./answer-input.mjs";
import { collectAcceptance, linkedRequirementDocuments, readRequirementAcceptance } from "./requirement-acceptance.mjs";
import { firstRequirementDocument, productDocuments, productDocumentLayout, allocateIds, needsInterfaces, productDocumentPath, requirementsSetDocuments, QUESTION_ID_FLOOR, manifestDesignPath, PER_ID_LAYOUT, unitDocumentPath } from "./product-documents.mjs";
import { localizeNewSession } from "./session-state.mjs";
import { approvedVerdictContract } from "./verdict.mjs";
import { documentFormat, frontMatterValue } from "./document-format.mjs";
import { UNDECIDED_ANSWER_TERMS } from "./requirements-answer-words.mjs";
import { briefChoiceValue, HEAVY_NON_FUNCTIONAL_ASPECTS } from "./requirements-weight.mjs";
import { expandOutputText, INTAKE_FILL_WITH, intakeFillExample, intakeFillGuide, intakeNextStep, PRODUCT_KEPT_STEP, setWithoutIntakeStep } from "./requirements-next-steps.mjs";
// 依頼を作る時だけ Git を読む（会話の終わりの点検が読む intake-brief.mjs には Git の読み取りを置かない）。
import { uncommittedAtCreate } from "./intake-brief-git.mjs";
import { namedAnswerers } from "./requirements-checks.mjs";
import { BRIEF_SUCCESS_ITEM, BRIEF_SUCCESS_WRITTEN, briefAgreedAnswerers, briefAskAnswers, briefAskOmittable, outlineAskProblems, BRIEF_GATE, BRIEF_ITEMS, BRIEF_STEPS, briefCreateNextStep, briefExpanded, briefItem, briefNextStep, briefOutlineState, briefRows, briefSheet, briefStatus, briefVersion, emptyBrief, existingDocumentsAtCreate, hasBriefLedger, UNIT_REQUIREMENT_DIRECTORY, unitRequirementPath, isUnknownAnswer, outlineOpenProblems, readBriefAgreement, rowProvenance, unownedRequirementCount, unrestatedUnknowns } from "./intake-brief.mjs";
import { OUTLINE_ASK_TOPICS, OUTLINE_WRITES_LABEL, OUTLINE_WRITES_NONE, OUTLINE_AMEND_LIMIT, outlineDifferences, outlineFieldsOfItem, normalizeOutline, OUTLINE_FILE_EXAMPLE, OUTLINE_FLOW_KEYS, OUTLINE_FLOW_LABELS, OUTLINE_LIMITS, OUTLINE_USAGE, unsafeCharacter } from "./intake-brief-outline.mjs";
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
// quoteKind は引用の種類（full 全文・line 1 行・sentence 文 1 つ・sentences 続いた文）。無い行（前の版の台帳）は「記録なし」として読む。
const ROUTE_FIELDS = ["answeredVia", "quote", "humanEntryId", "humanEntryAt", "quoteSha256", "transcriptSha256", "answerSource", "quoteKind", "verifiedAt"];
// board の使い捨ての受領（board のサーバーが人のボタンの押下ごとに書き、intake approve --via board が確かめて消す）。
export const BOARD_DECISIONS_DIRECTORY = ".harness/runtime/board-decisions";
const BOARD_DECISION_MAX_AGE_MS = 10 * 60 * 1000;
const BOARD_DECISION_SKEW_MS = 60 * 1000;
const BOARD_DECISION_ID = /^[a-f0-9]{32}$/;
// 関門の受領の出す版の HEAD（approval.mjs の GIT_HEAD と同じ形。intake.mjs は approval.mjs を読まないので写す）。
const BOARD_GIT_HEAD = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// 主の例は答えのファイルの形（人の答えの文をコマンドの行に載せない）。旗の形は「1 件だけの時」の控えとして 1 つだけ残す。
const ANSWER_USAGE = '使い方: 答えを docs/product/intake/<依頼>/answers.json に JSON（{ "rows": [ { "question": "Q-01", "answer": "答え", "quote": "人の言葉そのまま" } ] }）で書き、intake answer --id <依頼> --file <そのパス> で記録します（何件でも 1 回。AI が資料・推測で埋めた案の行は "via": "agent" と answer）。1 件だけの時は intake answer --id ID --question Q-01 --answer "答え" --via chat --quote "人の言葉そのまま" [--actor 表示の名]（人が会話で答えた時）、または --via agent（AI が資料・推測で埋めた案）でも記録できます。';
// 次の手の文の中の、問いの答えの記録の仕方（主の例は答えのファイルの形。旗の形は「1 件だけの時」の控え）。verb は「記録してください」などの結びの言葉。
const answerFileNext = (id, verb) => `答えのファイル（docs/product/intake/${id}/answers.json。形は { "rows": [ { "question": "<問い>", "answer": "答え", "quote": "人の言葉そのまま" } ] }）に編集の道具で書いて intake answer --id ${id} --file <そのパス> で${verb}（何件でも 1 回。1 件だけの時は intake answer --id ${id} --question <問い> --answer "答え" --via chat --quote "人の言葉そのまま" でもよい）`;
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
      `次の手: 台帳から消えた問いを人に聞いて記録し直してください（台帳（intake.json）に作成時の問いを戻し、AI の案をまとめて人に見せ、人の言葉をもらってから、その原文を${answerFileNext("<依頼>", "記録します")}）。`,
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
    // 骨子の合意で閉じた目的・範囲の問い（経路 brief）は、ここでは聞き直しに数えない（受領証と版は intake approve が照らす）。
    humanRouteReanswers:manifest.questions.filter(q=>q.status==='answered' && rule(q).humanDecision && rule(q).material && q.answeredVia!=='chat' && !closedByBrief(manifest, q)),
    instruction:intakeInstruction(manifest),
    executionAuthorized:false,
  };
}

// intake show の work.instruction。骨子の段を通る依頼は、骨子の順（言い直しと問いで止まる → 答えを記録 → 骨子の合意 → 展開 → 残りを埋めて回答の画面）で書く。
function intakeInstruction(manifest) {
  const investigate = "agentInvestigationsはagentが資料・既存の回答・許可された読取で解決し、人に回さない。";
  const ask = "humanDecisionTopicsは原要求を照合したうえで、作る前に決めることを落とさず人に聞く（問いを減らさない。人の負荷は、軽い問いに仮の答え（おすすめ）を置く・重い順に並べる・回を分ける、で下げる。目的・範囲などの重い問いには仮の答えを置かない）。";
  const noBurden = "CLI・hash・JSON記入を人へ要求しない。";
  const record = `${HUMAN_ANSWER_RULE}人が会話で答えた言葉は、${answerFileNext("<依頼>", "記録する")}。`;
  if (!hasBriefLedger(manifest)) return `${investigate}${ask}形 3（段 2・3）の依頼は回答の画面で聞き、問いを渡したらそのターンを終える。${noBurden}${record}`;
  const order = `この依頼は骨子の段を通る。順は、${BRIEF_ORDER}。`;
  if (!briefExpanded(manifest)) {
    return `${order}今は展開の前: ${BRIEF_STEPS.first}。${BRIEF_STEPS.noDocuments}。${BRIEF_STEPS.record}。${HUMAN_ANSWER_RULE}骨子の項目の案は「B-04 の案: 答えの文」の形（項目の ID と案を同じ行）で見せる。${BRIEF_STEPS.outline}。${BRIEF_STEPS.page}。${BRIEF_STEPS.reply}。合意の後に ${BRIEF_STEPS.expand}。展開の前は intake answer・intake question add を使わない（humanDecisionTopics の問いは、展開の後に回答の画面で聞く）。${noBurden}`;
  }
  return `${order}今は展開の後: 目的・範囲（Q-01・Q-02）は骨子の合意で閉じているので聞き直さない。${investigate}${ask}残りの雛形の行を AI の案で埋めてから回答の画面で聞き、問いを渡したらそのターンを終える。${noBurden}${record}`;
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

// 骨子の段の間の作業記録の行（展開で、すぐに文書を作る依頼の行に置き換える）。
const sessionStateLine = (manifest, briefStage) => (briefStage
  ? `- 依頼を記録した（\`docs/product/intake/${manifest.id}/intake.json\`）。骨子（目的・使う人と場面・範囲 ほか）を人と決める前で、要件の文書はまだ作っていない。`
  : `- 依頼を記録した（\`docs/product/intake/${manifest.id}/intake.json\`）。要件・設計・計画はたたき台で、作るものはまだ承認されていない。`);
// 次の手の文の <依頼>・<作業記録> に、この依頼の ID を入れる。
const briefStepText = (text, manifest) => text.replaceAll("<依頼>", manifest.id).replaceAll("<作業記録>", manifest.sessionId);
// 骨子の段の間は、骨子の順（言い直しと問いで止まる → 答えを記録 → 骨子の合意 → 展開 → 残りを埋めて回答の画面）で書く。
const sessionNextLines = (manifest, briefStage) => (briefStage
  ? [`- ${BRIEF_STEPS.first}。`, `- ${BRIEF_STEPS.noDocuments}。`, `- ${briefStepText(BRIEF_STEPS.record, manifest)}。`, `- ${briefStepText(BRIEF_STEPS.outline, manifest)}。`,
    `- ${briefStepText(BRIEF_STEPS.page, manifest)}。`, `- ${briefStepText(BRIEF_STEPS.reply, manifest)}。`,
    `- 骨子の合意の後に、${briefStepText(BRIEF_STEPS.expand, manifest)}。残りの雛形の行を AI の案で埋めてから、回答の画面を人に渡して止まり、承認を求める。`].join("\n")
  : "- 確認事項を解決し、要件を具体化して承認を求める。");
const sessionBlockerLine = (briefStage) => (briefStage ? "- 骨子の合意（brief）待ち。その後に、作るものについての利用者の承認待ち。" : "- 作るものについての利用者の承認待ち。");

function sessionDocument(manifest, requirementPath, architecturePath, planPath, { briefStage = false } = {}) {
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

${sessionStateLine(manifest, briefStage)}

## Next actions

${sessionNextLines(manifest, briefStage)}

## Blockers and human gates

${sessionBlockerLine(briefStage)}
`;
}

async function resolveIntake(root, id) {
  const cleaned = cleanInline(id);
  if (!cleaned) throw new Error("依頼の ID を --id で指定してください（依頼の ID は docs/product/intake/ の下のフォルダーの名前です）。");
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
  if (!title || !summary) throw new Error("intake create には --title（題）と --summary（依頼の文）が要ります（例: intake create --title \"受注の照会\" --summary \"依頼の文\"）。");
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
  const sessionPath = `work/sessions/${sessionId}.md`;
  // 骨子の段（CLI の入口の intake create の段 2・3 だけが briefStage を渡す。内部の既定は今までどおり、すぐに文書を作る）。
  // 依頼の記録と作業記録だけを作り、依頼の記録に骨子の台帳（空）を持たせる。要件の正本の組・設計の文書・実行計画は作らない
  // （骨子の合意の後に intake expand が作る）。
  if (tier && options.briefStage === true) {
    for (const candidate of [sessionPath, unitDocumentPath(name), `work/plans/${name}-実行計画.md`]) {
      if (await existsIgnoringCase(root, candidate)) throw new Error(`同じ名前の文書が既にあるため、上書きせずに止めました: ${candidate}。続きの依頼なら既存の作業記録から再開し、別の機能なら --name で別の名前を指定してください。`);
    }
    manifest.documentLayout = PER_ID_LAYOUT;
    manifest.artifacts = { sessionPath };
    manifest.createdDocuments = [];
    // 作成の時に既にあった文書を残す（前からある組・設計の文書・実行計画を、この依頼が骨子の合意の前に書いた物と読まないため）。
    manifest.briefStage = { name, legacyNames, createdAt, existing: await existingDocumentsAtCreate(root, { readGit: uncommittedAtCreate }) };
    manifest.brief = emptyBrief(createdAt);
    manifest.sources = await collectSources(root, id, optionList(options.source));
    await atomicWrite(join(root, sessionPath), localizeNewSession(sessionDocument(manifest, "unassigned", null, "unassigned", { briefStage: true })));
    // Publish the manifest last. Its presence is the durable intake commit marker.
    await writeJson(join(root, "docs", "product", "intake", id, "intake.json"), manifest);
    // 出どころの分からない組（依頼の記録も承認も無い形 3 の文書が既にある）の時は、その文書の扱いを next の先頭に出す（雛形を埋める向きへ進ませない）。
    const unownedCount = unownedRequirementCount(manifest.briefStage.existing);
    console.log(JSON.stringify({ intake: `docs/product/intake/${id}/intake.json`, session: sessionPath, created: [], stage: "brief",
      briefItems: BRIEF_ITEMS.map((item) => ({ id: item.id, label: item.label, required: item.required })),
      briefRows: BRIEF_ROWS_NOTE,
      next: unownedCount !== null ? `${setWithoutIntakeStep(unownedCount)}。その後の順: ${briefCreateNextStep(manifest)}` : briefCreateNextStep(manifest) }, null, 2));
    return manifest;
  }
  const { layout, paths } = await writeIntakeDocuments(root, manifest, { name, legacyNames, format, sessionPath, newSession: true, sourceList: optionList(options.source) });
  await atomicWrite(join(root, sessionPath), localizeNewSession(sessionDocument(manifest, paths.requirementPath, manifest.designPath, paths.planPath)));
  // Publish the manifest last. Its presence is the durable intake commit marker.
  await writeJson(join(root, "docs", "product", "intake", id, "intake.json"), manifest);
  const notes = layoutNotes(layout);
  // 形 3 は、回答の画面を渡す前に雛形を埋める次の手（requirements-next-steps.mjs）。
  console.log(JSON.stringify({ intake: `docs/product/intake/${id}/intake.json`, session: sessionPath, ...manifest.artifacts, ...(manifest.designPath ? { design: manifest.designPath } : {}), created: manifest.createdDocuments, ...(notes.length ? { notes } : {}), ...(format === 3 ? { next: intakeNextStep(tier), ...intakeFillGuide() } : {}) }, null, 2));
  return manifest;
}

// 作ったもの・既存を使ったもの・複数あって決められないものを分けて示す（既存の共有文書は変更していない）。
function layoutNotes(layout) {
  const reused = Object.entries(layout.shared).filter(([, found]) => !found.create && found.paths.length === 1).map(([role, found]) => `${SHARED_LABELS[role]}: ${found.paths[0]}`);
  return [
    ...(reused.length ? [`既存の文書を使いました（変更していません）: ${reused.join('、')}`] : []),
    ...Object.entries(layout.candidates).map(([role, candidates]) => `${SHARED_LABELS[role]}が複数あるため新しく作らず、既存のすべてを参照しました: ${candidates.join('、')}`),
    ...Object.entries(layout.featureDocs).map(([role, docs]) => `旧版の機能ごとの設計書（${docs.join('、')}）はその機能の設計として変更せずに残し、製品全体の${SHARED_LABELS[role]}を新しく作りました。`),
    ...layout.omitted.map(role => `${SHARED_LABELS[role]}は全体の索引で対象外のため作りませんでした。`),
  ];
}

/**
 * 依頼の文書（要件・設計・実行計画。形 3 は要件の正本の組と最初の要求の文書）を作り、依頼の記録（manifest）に文書の欄を書く。
 * intake create（内部の既定と形 2）と、骨子の合意の後の intake expand が同じこの関数を使う（作る物は同じ）。作業記録と依頼の記録は呼ぶ側が書く。
 * - newSession: 作業記録を新しく作る時（同じ名前の作業記録があれば断る）。展開では false。
 * - sourceList: 資料を取り込む時の一覧（展開では null。資料は骨子の段の作成で取り込み済み）。
 * - brief: 展開の時の、合意した骨子（briefExpansion の結果）。目的と範囲の文書の 3 節と最初の要求の文書の説明に骨子の文を入れ、
 *   骨子の合意で閉じた問いの未決の行を立てず、「分からない」の項目を未決の行にする。
 */
async function writeIntakeDocuments(root, manifest, { name, legacyNames, format, sessionPath, newSession, sourceList = null, brief = null }) {
  const { capabilities, workloadSelection } = manifest;
  // 製品に1つの文書（全体設計・データ設計・環境設計・運用手順）は、既にあれば使い、変更しない。
  const layout = await productDocumentLayout(root, name, { ui: capabilities.ui, interfaces: needsInterfaces(workloadSelection.selectedIds), format });
  const paths = layout.artifacts;
  const legacyPaths = legacyNames.flatMap(alias => ['docs/product/requirements', 'docs/product/architecture', 'work/plans'].map(dir => `${dir}/${alias}.md`));
  const createdPaths = layout.created.map(key => paths[`${key}Path`]);
  for (const candidate of [...createdPaths, paths.planPath, ...(newSession ? [sessionPath] : []), ...legacyPaths]) {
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
  if (sourceList) manifest.sources = await collectSources(root, manifest.id, sourceList);
  const product = await productName(root, manifest.title);
  const documents = await productDocuments(manifest, layout, { name, product, ids });
  let firstRequirement = await firstRequirementDocument(manifest, layout, ids); // 段 2・3: 最初の要求の文書（要求/REQ-NN-<題>.md）
  if (firstRequirement && brief) firstRequirement = { ...firstRequirement, text: withBriefDescription(firstRequirement.text, brief) };
  if (firstRequirement) manifest.createdDocuments.push(firstRequirement.path);
  collectAcceptance({ path: paths.requirementPath, text: documents.requirement }, firstRequirement ? [firstRequirement] : []);
  // 共有の正本は無い物だけを作る（既にある正本は上書きしない）。目的と範囲の文書は、今回作る時だけ骨子の文を入れる。
  const productPath = (layout.requirementsSet ?? []).find(entry => entry.template === "product")?.path ?? null;
  for (const [path, content] of Object.entries(await requirementsSetDocuments(manifest, layout, { product }))) {
    await atomicWrite(join(root, path), brief && path === productPath ? withBriefProduct(content, brief) : content);
    // 目的と範囲の文書を今回作った時だけ、骨子で選ばれた答える人を、表と観点の行と未決に書く（前からある文書は書き換えない。展開の出力で知らせる）。
    if (brief && path === productPath) brief.productWritten = true;
  }
  // issueNotes: 骨子の 1 枚で人が選んだ権限の答えを、展開がどう扱ったかの知らせ（展開の出力の notes に出す）。
  let issueNotes = [];
  if (format === 3) {
    issueNotes = (await (await import("./intake-issues.mjs")).writeIntakeIssues(root, manifest, intakeWork(manifest).humanDecisionTopics,
      brief ? { closedQuestions: brief.closedQuestions, briefUnknowns: brief.unknowns, aspectAnswers: brief.aspectAnswers, agreement: brief.agreement, askTo: brief.productWritten ? brief.sheet?.askTo ?? [] : [], usersClosed: brief.usersClosed === true } : undefined))?.notes ?? [];
  }
  for (const [key, content] of Object.entries(documents)) await atomicWrite(join(root, paths[`${key}Path`]), content);
  if (firstRequirement) await atomicWrite(join(root, firstRequirement.path), firstRequirement.text);
  await atomicWrite(join(root, paths.planPath), executionPlan(manifest, layout, name, ids.PLAN[0]));
  return { layout, paths, ids, issueNotes };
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

// ---- 答えのファイル（intake brief set --file・intake answer --file） ----
// 人の答えの文をコマンドの行に載せない入口。行に書くのは依頼の ID とパスだけで、行ごとの検査と照合は旗の形と同じ関数を通す。

// --file と一緒には書けない旗（答えの旗）。
const ANSWER_FLAG_KEYS = ["item", "question", "answer", "quote", "key", "ask", "source", "via", "actor"];
// 答えのファイルを書く前に読む所（intake create の出力）に出す、行の数の決まり。
const BRIEF_ROWS_NOTE = `答えのファイルは 1 項目 1 行（${BRIEF_ITEMS.filter((item) => !item.multiple).map((item) => item.id).join("・")}。同じ項目を 2 行書くと断る）。範囲のやること・やらないことは同じ行に書く。人の言葉が別々の行に分かれている時は、片方を引用にし、もう片方は行を複数持てる項目（${BRIEF_ITEMS.filter((item) => item.multiple).map((item) => `${item.id} ${item.label}`).join("・")}。key で分ける）の行に引く。`;
const BRIEF_FILE_FIELDS = ["item", "quote", "answer", "key", "ask", "via", "source", "actor"];
const ANSWER_FILE_FIELDS = ["question", "answer", "quote", "via", "actor"];

function assertFileAlone(options, command) {
  const mixed = ANSWER_FLAG_KEYS.filter((key) => options?.[key] !== undefined);
  if (!mixed.length) return;
  throw new Error([`${command} の --file は、答えの旗（${mixed.map((key) => `--${key}`).join("・")}）と一緒には書けません（どちらか一方にします）。台帳は変えていません。`,
    `次の手: 答えを全部ファイルの rows に書いて ${command} --id <依頼> --file <JSON のパス> だけで記録するか、--file を外して旗の形で 1 件だけ記録してください。`].join("\n"));
}

// 答えのファイルを読み、形（rows）を確かめる。断る時は台帳を変えない（読むだけ）。
async function readAnswerRows(root, manifest, options, { command, fields, required, destination }) {
  const file = singleOption(options, "file", "--file").trim();
  const example = `docs/product/intake/${manifest.id}/answers.json`;
  const refuse = (reason) => new Error([`${command} --file を記録できません: ${reason}。台帳は変えていません。`,
    `次の手: 答えを ${example} に JSON（{ "rows": [ … ] }）で書き、${command} --id ${manifest.id} --file ${example} で記録してください。`].join("\n"));
  if (!file) throw refuse("--file に JSON のパスがありません");
  const outlineFile = manifest.brief?.outlineFile;
  const read = await readIntakeJsonFile(root, file, { intakeId: manifest.id, label: "答えのファイル", pathLabel: "answer file", refuse, direct: true, noLinks: true,
    reserved: typeof outlineFile === "string" && outlineFile ? { [outlineFile]: `整理した骨子として記録済みのファイル（${cleanInline(outlineFile).slice(0, 200)}）は指定できません（答えのファイルは別の名前で書きます）` } : {},
    sizeHint: "。分けて記録してください", jsonHint: `。${ANSWER_JSON_HINT}` });
  const { rows, problems } = parseAnswerRows(read.parsed, { fields, required, destination });
  if (!rows) {
    throw new Error([`${command} --file を記録できません: 答えのファイルの形が合いません（${problems.length} 件）。台帳は変えていません。`,
      ...problems.map((problem) => `- ${problem}。`), `次の手: ${read.relativePath} を直して、同じコマンドを打ち直してください。`].join("\n"));
  }
  return { read, rows };
}

// 行ごとの断りをまとめた文（断られた行の全部の番号・行き先・理由を並べる。1 回の打ち直しで全部直せるように）。
// 行ごとの理由は短くする: 旗の形の断りの文に付く長い文（使い方 usage と、人の答えの決まり HUMAN_ANSWER_RULE）を行の理由から外し、
// 外した文だけを、断りの文の最後に 1 回ずつ出す（行ごとに繰り返さない。文の中身は旗の形と同じ）。
function rowReasons(failures, usage) {
  const sorted = [...failures].sort((a, b) => a.number - b.number);
  const tails = [HUMAN_ANSWER_RULE, usage];
  const lines = sorted.map((entry) => `- 行 ${entry.number}（${entry.target}）: ${cleanInline(tails.reduce((text, tail) => text.split(tail).join(""), String(entry.reason)))}`);
  return { sorted, lines, usageLine: tails.filter((tail) => sorted.some((entry) => String(entry.reason).includes(tail))) };
}

function rowsRefused(command, read, failures, usage) {
  const { sorted, lines, usageLine } = rowReasons(failures, usage);
  return new Error([`${command} --file を記録できません: ${new Set(sorted.map((entry) => entry.number)).size} 行が断られました。台帳は変えていません。`,
    ...lines,
    `次の手: ${read.relativePath} を直して、同じコマンドを打ち直してください（答えのファイルは消していません）。`, ...usageLine].join("\n"));
}

// 会話の記録を読めなかった時（場所が無い・上限・駆動役の中など。どの行の引用も照らせていない）の断り。
function fileRouteError(command, result, failures, usage) {
  const { lines, usageLine } = rowReasons(failures, usage);
  return new Error([`${command} --file を記録できません: ${result.reason}台帳は変えていません。`, ...lines, `次の手: ${result.next}`, ...usageLine].join("\n"));
}

// 行の欄を旗の形の引数にする。via を省いた行は、quote があれば chat（quote の無い行は via が必須なので、旗の形と同じ断りになる）。
const rowAsOptions = (row) => ({ ...row, ...(row.via === undefined && typeof row.quote === "string" && row.quote.trim() ? { via: "chat" } : {}) });

async function answerIntakeFromFile(root, options) {
  const command = "intake answer";
  assertFileAlone(options, command);
  const { manifest } = await resolveIntake(root, options.id);
  await assertBriefExpanded(root, manifest, command);
  const { read, rows } = await readAnswerRows(root, manifest, options, { command, fields: ANSWER_FILE_FIELDS, required: ["question", "answer"],
    destination: (row) => cleanInline(row.question).toUpperCase() });
  const failures = [], entries = [];
  rows.forEach((row, at) => {
    const number = at + 1, target = cleanInline(row.question).toUpperCase().slice(0, 40);
    try {
      const input = answerInput(rowAsOptions(row));
      const asked = (manifest.questions ?? []).find((item) => String(item.id).toUpperCase() === input.questionId);
      if (!asked) throw new Error(`問いが台帳にありません: ${input.questionId}。台帳は変えていません。次の手: intake show --id ${manifest.id} で台帳の問いの ID を確かめて、指定し直してください。`);
      entries.push({ number, target, input, asked, verified: null });
    } catch (error) { failures.push({ number, target, reason: error.message }); }
  });
  // 人の言葉の照合は台帳の lock の外で、会話の記録の 1 回の読み取りで全部の行を照らす。
  const chat = entries.filter((entry) => entry.input.via === "chat");
  if (chat.length) {
    const checked = await verifyHumanQuotes(root, { items: chat.map(({ input, asked }) => ({ quote: input.quote, answer: input.answer, questionId: asked.id,
      questionText: typeof asked.question === "string" ? asked.question : undefined })), env: process.env });
    if (!checked.ok) throw fileRouteError(command, checked, failures, ANSWER_USAGE);
    chat.forEach((entry, at) => {
      const result = checked.results[at];
      if (result.ok) entry.verified = result; else failures.push({ number: entry.number, target: entry.target, reason: `${result.reason}次の手: ${result.next}` });
    });
  }
  if (failures.length) throw rowsRefused(command, read, failures, ANSWER_USAGE);
  return withLockedIntake(root, options.id, (record) => answerIntakeLocked(root, entries, record, read));
}

export async function answerIntake(root, options) {
  assertNoSecrets(JSON.stringify(options));
  if (options?.file !== undefined) return answerIntakeFromFile(root, options);
  const input = answerInput(options);
  // 人の言葉の照合は台帳の lock の外で行う（会話の記録を読む間、ほかの答えを待たせない）。
  let verified = null;
  if (input.via === "chat") {
    // AI の案の行の照合に、問いの ID と問いの文を使う（lock の外で台帳を読む）。台帳に無い問いは照合の前に断る（lock の中でも確かめ直す）。
    const { manifest } = await resolveIntake(root, options.id);
    await assertBriefExpanded(root, manifest, "intake answer");
    const asked = (manifest.questions ?? []).find((item) => String(item.id).toUpperCase() === input.questionId);
    if (!asked) throw new Error(`問いが台帳にありません: ${input.questionId}。台帳は変えていません。次の手: intake show --id ${manifest.id} で台帳の問いの ID を確かめて、指定し直してください。`);
    verified = await verifyHumanQuote(root, {
      quote: input.quote, answer: input.answer, questionId: asked.id,
      questionText: typeof asked?.question === "string" ? asked.question : undefined, env: process.env,
    });
    if (!verified.ok) throw routeError("intake answer --via chat を記録できません", verified);
  }
  return withLockedIntake(root, options.id, (record) => answerIntakeLocked(root, [{ input, verified }], record));
}

// entries: [{ input, verified, number? }]（旗の形は 1 件、答えのファイルは行の数だけ）。全部の行を確かめてから、台帳を 1 回だけ書く。
// file は答えのファイルの読み取りの結果（旗の形は null）。記録の後に道具が消す。
async function answerIntakeLocked(root, entries, { path, manifest }, file = null) {
  await assertBriefExpanded(root, manifest, "intake answer");
  const found = entries.map(({ input }) => {
    const question = manifest.questions.find((item) => item.id.toUpperCase() === input.questionId);
    if (!question) throw new Error(`問いが台帳にありません: ${input.questionId}。台帳は変えていません。次の手: intake show --id ${manifest.id} で台帳の問いの ID を確かめて、指定し直してください。`);
    return question;
  });
  // 審判（verdict-contract）が承認済みなら、回答の変更は審判が凍結した要件を変える。何も書かずに止める。
  // approvedVerdictContract は無い・revoked なら null、読めない受領証は例外（fail-closed）。
  if (await approvedVerdictContract(root, manifest.sessionId)) {
    throw new Error(`審判（verdict-contract）が承認済みのため、intake answer はできません（回答を変えると審判が凍結した要件定義が変わります）。${verdictReviseHint(manifest)}`);
  }
  entries.forEach(({ input, verified }, at) => {
    const question = found[at];
    question.status = "answered";
    question.answer = input.answer;
    question.answeredBy = input.actor;
    question.answeredAt = timestamp();
    // 経路の欄は答えごとに書き直す（前の答えの照合の記録を残さない）。会話の記録のパスは書かない（依頼記録は commit される）。
    // 骨子の合意で閉じた記録（closedBy）も、答え直した問いには残さない（この答えの経路は今回の --via）。
    for (const field of ROUTE_FIELDS) delete question[field];
    delete question.closedBy;
    question.answeredVia = input.via;
    if (input.via === "chat") {
      Object.assign(question, {
        quote: input.quote, humanEntryId: verified.entryId, humanEntryAt: verified.entryAt ?? null,
        quoteSha256: verified.quoteSha256, transcriptSha256: verified.transcriptSha256, answerSource: verified.answerSource, quoteKind: verified.quoteKind, verifiedAt: timestamp(),
      });
    }
  });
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
  if (file) {
    // 答えのファイルの出力は短い 1 つの JSON（行の本文を繰り返さない）。記録できたので、道具が答えのファイルを消す。
    console.log(JSON.stringify({ id: manifest.id, status: manifest.status,
      recorded: entries.map(({ input, verified, number }) => ({ row: number, question: input.questionId, via: input.via, ...(verified ? { quoteKind: verified.quoteKind } : {}) })),
      file: await removeAnswerFile(file) }, null, 2));
    return manifest;
  }
  const [{ input, verified }] = entries;
  console.log(JSON.stringify({ id: manifest.id, status: manifest.status, answered: input.questionId, via: input.via, ...(verified ? { quoteKind: verified.quoteKind } : {}) }, null, 2));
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
  await assertBriefExpanded(root, manifest, "intake question add");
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
    `次の手: AI の案をまとめて人に見せ、人の言葉をもらってから、その原文を${answerFileNext("<依頼>", "記録してください")}（案を 1 行ずつ「Q-20 の案: 答えの文」の形で見せれば、人の 1 回の了承で、見せた案のそれぞれを記録できます）。人に聞かずに AI が埋めないでください。`,
    `理由: これらは人の判断の問い（resolutionOwner: human-decision）で、答えが人の経路（--via chat）で記録されていません（AI の案（--via agent）か、経路の無い答え）。${HUMAN_ANSWER_RULE}`,
  ].join("\n"));
}

// 大事な問いが開いたままの承認の断り。どの問いが開いているか（ID と題。多ければ先頭の数件と残りの件数）と、問いの種類ごとの次の手を言う。
// - 人の判断の問いで、形 3 の依頼の作成で道具が未決の行に結んだ物: 回答の画面で人が答え、requirements import で取り込む。
// - ほかの人の判断の問い: 会話で人に聞いて、intake answer で記録する。
// - AI が調べる問い: 資料を調べて、intake answer --via agent で記録する。
const OPEN_QUESTION_SHOWN = 5;
const OPEN_QUESTION_TITLE_LENGTH = 40;
function openQuestionsError(manifest, open, rule) {
  const title = (item) => {
    const text = [...cleanInline(String(item.question ?? ""))];
    return text.length ? `「${text.length > OPEN_QUESTION_TITLE_LENGTH ? `${text.slice(0, OPEN_QUESTION_TITLE_LENGTH).join("")}…` : text.join("")}」` : "";
  };
  const shown = open.slice(0, OPEN_QUESTION_SHOWN).map((item) => `${item.id}${title(item)}`).join("、");
  const rest = open.length > OPEN_QUESTION_SHOWN ? ` ほか ${open.length - OPEN_QUESTION_SHOWN} 件` : "";
  const form3 = manifest.tier === 2 || manifest.tier === 3;
  const linked = (item) => form3 && Array.isArray(manifest.questionIssues?.[item.id]) && manifest.questionIssues[item.id].length > 0;
  const ids = (list) => list.map((item) => item.id).join(", ");
  const human = open.filter((item) => rule(item).humanDecision);
  const onScreen = human.filter(linked), inChat = human.filter((item) => !linked(item)), agent = open.filter((item) => !rule(item).humanDecision);
  const steps = [];
  if (onScreen.length) steps.push(`次の手（回答の画面で人が答える問い: ${ids(onScreen)}）: 回答の画面で人に答えてもらう（まだ渡していなければ、要件の雛形の行を埋めた後に requirements views --tier ${manifest.tier} --write で作り、出力の tell の文を人に伝えて止まる。渡してあれば返事を待つ）。人が保存したファイルの場所を伝えたら requirements import --tier ${manifest.tier} --file <そのパス> で取り込む（intake answer は要らない）。`);
  if (inChat.length) steps.push(`次の手（会話で人に聞く問い: ${ids(inChat)}）: 会話で人に聞いて止まり、人の言葉をもらってから、その原文を${answerFileNext(manifest.id, "記録する")}。`);
  if (agent.length) steps.push(`次の手（AI が調べる問い: ${ids(agent)}）: 資料を調べ、intake answer --id ${manifest.id} --question <問い> --answer "調べた答え" --via agent で記録する。`);
  return new Error([
    `intake approve を記録できません: 大事な問いが ${open.length} 件、答えの無いまま開いています: ${shown}${rest}。承認は記録していません。`,
    ...steps,
    "開いた問いに答えを記録した後で、承認を取り直してください。人の判断の問いを、人に聞かずに AI が埋めないでください。",
  ].join("\n"));
}

function reaskError(failures) {
  const ids = [...new Set(failures.map(({ question }) => question.id))].join(", ");
  const first = failures[0].result;
  const detail = first.code === "autonomous" ? first.reason : `${first.reason}${first.causeReason ? `（${first.causeReason}）` : ""}`;
  const next = first.code === "autonomous" ? first.next
    : `前の答えをまとめて案として人に見せ、人の 1 回の了承をもらって、その原文を${answerFileNext("<依頼>", "記録し直してください")}（案は 1 行ずつ「Q-20 の案: 答えの文」の形で、問いの ID を添えて見せます）。`;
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
// 読めない・案件の外のパスは形 3 でないと見る。直下かどうかは、書き方でなく実際の場所で比べる（unitRequirementPath。.. を挟む・区切りを重ねる・
// 大文字と小文字を変える書き方で外れない）。
export async function isUnitRequirementFile(root, requirementPath) {
  const path = unitRequirementPath(root, requirementPath);
  if (!path) return false;
  try {
    const text = await readFile(pathInside(root, path), "utf8");
    return documentFormat(text) === 3 && frontMatterValue(text, "part") === "まとまり";
  } catch { return false; }
}

// まとまりの承認を止める物が残っている時の断りの文（requirementApprovalStatus の結果から作る）。依頼の承認（intake approve）と、
// 依頼の記録の無い形 3 の組の承認（approval create --gate product-intent）が同じ文を使う。
export function requirementBlockedMessage(status) {
  return [
    `要件のまとまり「${status.unit}」に、承認を止める物が残っています: ${status.reasons.join("。")}。`,
    ...status.nextSteps.map((step) => `次の手: ${step}。`),
    "承認の 1 枚（docs/product/requirements/表示/承認の1枚-*.md）に中身があります。",
  ].join("\n");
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

// 会話の記録の場所の新しさと、無人の実行だけによる失敗。人が承認の言葉を書いた時には変わるので、承認を頼む前の確かめでは数えない。
// 照らし直しの失敗は、場所の理由を cause に持つ（code は not-reverifiable）。
const CONVERSATION_TIMING_CODES = new Set(["autonomous", "no-pointer", "stale-pointer"]);
const timingOnly = (result) => CONVERSATION_TIMING_CODES.has(result.code) || CONVERSATION_TIMING_CODES.has(result.cause);

/**
 * 承認を人に頼む前に、intake approve が承認の言葉を見る前に断る物を集める（人が「承認します」と書いた後に、道具が記録を断る形を作らない）。
 * 読むだけ。まだ承認していない依頼のうち、要件がまとまりの文書の物だけを見る。
 * @param {{ paths?: Set<string>|null }} [options]  paths: 見るまとまりの文書（要件の正本の組からの相対パス）。無ければ全部
 * @returns {Promise<{ id: string, path: string, message: string }[]>}  path は要件の正本の組からの相対パス。
 */
export async function approvalRequestProblems(root, { paths = null } = {}) {
  const directory = pathInside(root, "docs/product/intake"), problems = [];
  if (!await exists(directory)) return problems;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    let manifest;
    try { manifest = JSON.parse(await readFile(pathInside(root, `docs/product/intake/${entry.name}/intake.json`), "utf8")); } catch { continue; }
    if (manifest.approval || manifest.status === "accepted") continue;
    // 依頼の記録のパスの書き方（区切り・大文字と小文字）でなく、実際の場所で比べる（書き方の違いで、確かめが黙って抜けない）。
    const path = unitRequirementPath(root, String(manifest.artifacts?.requirementPath ?? ""))?.replace(UNIT_REQUIREMENT_DIRECTORY, "");
    if (!path || (paths && !paths.has(path))) continue;
    try { await approvalReadiness(root, manifest, { asking: true }); }
    catch (error) { problems.push({ id: manifest.id, path, message: error.message }); }
  }
  return problems;
}

/**
 * 承認の言葉（か board の受領）を見る前に確かめる物の全部。足りなければ、次の手を添えて断る。intake approve と、承認を人に頼む前の確かめが同じ物を使う。
 * @param {{ asking?: boolean }} [options]  asking: 承認を頼む前の確かめ（未定の答えの知らせを出さず、会話の場所の新しさだけの失敗は数えない）
 */
async function approvalReadiness(root, manifest, { asking = false } = {}) {
  // 骨子の段を通る依頼（骨子の台帳を持つ）は、今の台帳への骨子の合意と展開が無ければ承認しない。台帳の無い前の依頼には当てない。
  await assertBriefAgreed(root, manifest, "intake approve");
  // 人の判断の問いか・重要かは、保存された欄ではなく作成時と同じ規則から決め直す（台帳の格下げで止めを抜けない）。
  const rule = questionRules(manifest);
  // 問いを台帳から消す・番号を変えると決め直しの外に出るので、番号の形と、必ず作られる人の判断の問いが揃っているかを先に確かめる。
  assertQuestionLedger(manifest, rule);
  // 骨子の合意で閉じた問い（answeredVia: brief）は、目的・範囲の問いだけで、今も有効な骨子の合意の受領証と版で確かめる。
  // 確かめられない物が 1 つでもあれば承認しない（依頼の記録の経路の欄を書き換えただけでは通らない）。
  const briefRoute = await briefRouteCheck(root, manifest);
  if (briefRoute.failures.length) throw briefRouteError(manifest, briefRoute);
  // 骨子の合意で埋めた観点の行（権限）も、受領証と版と、人が選んだ答えで確かめる。
  const briefAspect = await briefAspectProblems(root, manifest);
  if (briefAspect.length) throw briefAspectError(briefAspect);
  // 骨子の直しの未決に、人が「後のとおり」でない答え（前のまま・書き直す）を決めたのに、展開が文書に入れた「後」の文が残っている時は承認しない
  // （戻すのは AI の仕事。道具は書き換えない。どの文をどこで直すかを出す）。
  const issuesLib = await import("./intake-issues.mjs");
  // 骨子の直しの問い（前と後を見て答える未決）は、消しても・書き換えても・依頼の記録から外しても、ここで止める。
  const amendRows = await briefAmendRowCheck(root, manifest, issuesLib);
  if (amendRows.error) throw amendRows.error;
  // 骨子の未決の行（依頼の記録の briefIssues）が、未決の一覧から消えていれば止める（その記録の無い依頼には当てない）。
  // 展開の印のある依頼だけ（前の版で展開が済んだ依頼は、今までどおり）。
  const briefGone = manifest.heavyProvenance === true ? await issuesLib.briefIssueRowsMissing(root, manifest) : [];
  if (briefGone.length) throw new Error([`intake approve を記録できません: 骨子の未決の行が、未決の一覧にありません（${briefGone.join("、")}）。骨子でまだ決まっていない事は、答える人が答えるまで未決の一覧に残します。承認は記録していません。`,
    `次の手: 展開した時の未決の一覧（${issuesLib.ISSUES_DOCUMENT_PATH}）から、その ID の行を、題の終わりの印（骨子の未決・骨子の直し）のまま戻す。表示を作り直して、答える人の回答の画面で答えをもらう。未決の番号を付け直した時（枝を合わせた後など）は、依頼の記録の briefIssues・questionIssues の番号が、今の行の番号と合っているかを確かめる。`].join("\n"));
  const amendLeft = await issuesLib.briefAmendProblems(root, amendRows.amended ? { ...manifest, brief: { ...manifest.brief, amended: amendRows.amended } } : manifest);
  if (amendLeft.length) {
    throw new Error([`骨子の直しの未決に、依頼した人が「後のとおり」でない答えを決めていますが、要件の文書が、その答えのとおりに直っていません（${amendLeft.length} 件。展開が入れた直した後の文が残っているか、直しで消した文が戻っていない）。承認しません。`,
      ...amendLeft.map((entry) => (entry.kind === "missing"
        ? `- ${entry.issue}「${entry.label}」: 人の答え「${entry.answer}」。直しで消した文「${entry.text}」が、要件の文書に戻っていません`
        : `- ${entry.issue}「${entry.label}」: 人の答え「${entry.answer}」。残っている文「${entry.text}」（${entry.paths.join("、")}）`)),
      "次の手: 上の文書の、その文を、人の答えのとおりに直す（「前のまま」なら合意した骨子の前の文に戻し、「書き直す」なら人が書いた文にする。道具は書き換えません）。直した後に、表示を作り直して、承認をやり直してください。"].join("\n"));
  }
  const byBrief = (item) => item.status === "answered" && item.answeredVia === BRIEF_ANSWER_VIA && briefRoute.passed.has(item.id);
  // 答えが未定の問いは未決として数え、承認の前に知らせる（止めない。stdout は受領証のパスだけのまま）。
  const undecided = undecidedAnswers(manifest.questions);
  if (undecided.length && !asking) process.stderr.write(`知らせ: 答えが「未定」「分からない」「未確認」の問いが ${undecided.length} 件あります（${undecided.join(", ")}）。未決として残り、承認しても決まりません。決まったら intake answer で答え直してください。\n`);
  // 形 3 の依頼の人の問いは、照合の通った画面からの取り込みに、その問いの未決への答える人の決まった答えがあれば答えたと数える
  // （intake answer は要らない。未決の行の状態だけを「決定」に書き換えても数えない）。
  const screen = await (await import("./intake-issues.mjs")).screenAnsweredQuestions(root, manifest);
  const onScreen = (item) => rule(item).humanDecision && item.status !== "answered" && screen.has(item.id);
  // 画面の答えで閉じたと数える問いは、問いと未決の結び（依頼の記録の questionIssues）が、その問いの観点の全部に届いている事と、
  // 「今回もこのままでよい」と答えた時に見せた値が今の値と同じ事を確かめる（結びの ID を抜く・替える、答えの後に値を変える形を通さない）。
  const linkProblems = await issuesLib.questionLinkProblems(root, manifest, manifest.questions.filter(onScreen).map((item) => item.id));
  if (linkProblems.length) throw new Error([`intake approve を記録できません: 回答の画面の答えで閉じた依頼の問いに、確かめられない所があります（${linkProblems.length} 件）。承認は記録していません。`,
    ...linkProblems.map((text) => `- ${text}`),
    "次の手: 問いと未決の結び（依頼の記録の questionIssues）を、展開が書いた形に戻す。値を変えた時は、元の値に戻すか、依頼した人に今の値でもう一度聞く（その問いの未決の行の「困ること」の値を今の値に直し、表示を作り直して、回答の画面で答えをもらう）。"].join("\n"));
  const open = manifest.questions.filter((item) => rule(item).material && item.status !== "answered" && !onScreen(item));
  if (open.length) throw openQuestionsError(manifest, open, rule);
  // 人の判断の問いは、人の経路（chat か画面の取り込みか、受領証と版で確かめた骨子の合意）の答えでなければ承認しない。
  // AI の案（agent）と経路の無い答え（0.19.0 まで）は人に聞く。
  const unrouted = manifest.questions.filter((item) => rule(item).material && rule(item).humanDecision && item.answeredVia !== "chat" && !onScreen(item) && !byBrief(item));
  if (unrouted.length) throw humanQuestionsError(unrouted);
  // 段 2・3 の依頼（要件がまとまりの文書）は、まとまりの承認を止める物が残っていれば承認しない（board の受領を使う前に確かめる）。
  // 形 2 の依頼（tier が無く、要件の文書も形 3 のまとまりでない）は通らない。requirements-approval.mjs は表示の道具を読むので、ここで初めて読む。
  const requirementsApproval = await formThreeApproval(root, manifest);
  if (requirementsApproval) {
    const status = await requirementsApproval.requirementApprovalStatus(root, manifest.artifacts.requirementPath);
    if (!status.canApprove) throw new Error(requirementBlockedMessage(status));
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
    else if (!(asking && timingOnly(result))) failures.push({ question, result });
  }
  if (failures.length) throw reaskError(failures);
  // 台帳は道具が依頼記録から描き直す部分なので、描き直した台帳で検査する。本文は書かれたとおりに検査する。
  await readRequirementAcceptance(root, manifest.artifacts.requirementPath, { text: withAnswerLedger(await readFile(pathInside(root, manifest.artifacts.requirementPath), "utf8"), manifest.questions) });
  return { rule, onScreen, byBrief, briefRoute, checked, requirementsApproval };
}

async function approveIntakeLocked(root, input, { path, manifest }) {
  const { actor } = input;
  const { rule, onScreen, byBrief, briefRoute, checked, requirementsApproval } = await approvalReadiness(root, manifest);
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
    // 骨子の合意で閉じた目的・範囲の問い: 確かめた受領証の場所と、固定した版を残す。
    if (byBrief(item)) return { question: item.id, via: BRIEF_ANSWER_VIA, ...briefRoute.passed.get(item.id) };
    const check = checked.get(item.id);
    // answerSource: human は人が言った言葉、assistant は AI が見せた案への人の了承。
    return check ? { question: item.id, via: "chat", entryId: check.entryId, quoteSha256: check.quoteSha256, ...(typeof check.answerSource === "string" ? { answerSource: check.answerSource } : {}), verifiedAt: check.verifiedAt }
      : { question: item.id, via: item.answeredVia ?? "none" };
  });
  // 受領証の evidence は空にしない。--evidence が無ければ、chat は人の承認の言葉、board は受領の id を書く。
  const evidence = input.evidence || (input.via === "chat" ? `会話の人の言葉: ${cleanInline(input.quote)}` : `board のボタンの受領: ${input.receipt}`);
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
  // 形 3 の組: 固定した行の中身の控えを書く（承認した範囲の確かめの頁が「前の中身」を見せる）。受領証を書けた後に書き、書けなくても失敗にしない。
  if (requirementScopes) await (await import("./requirement-scope-rows.mjs")).saveScopeRows(root, manifest.sessionId, "product-intent", requirementScopes);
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
  // 骨子の段を通る依頼は、骨子の台帳の状態（出どころの無い項目・合意の状態・次の手）も出す（台帳そのものは manifest.brief）。
  const briefWork = hasBriefLedger(manifest) ? { stage: briefExpanded(manifest) ? "expanded" : "brief", ...briefSummary(manifest, await readBriefAgreement(root, manifest)) } : null;
  console.log(JSON.stringify({...manifest,work:intakeWork(manifest), ...(briefWork ? { briefWork } : {})}, null, 2));
  return manifest;
}

// ---- 骨子の段（要件定義は骨子を人と決めてから文書にする） ----
// 台帳の定数・状態の判定は intake-brief.mjs。ここは台帳を書く CLI（intake brief set / remove / show）と、合意の後の展開（intake expand）。

const BRIEF_ITEM_LIST = BRIEF_ITEMS.map((item) => `${item.id} ${item.label}`).join("、");
// 主の例は答えのファイルの形（人の答えの文をコマンドの行に載せない）。旗の形は「1 件だけの時」の控えとして 1 つだけ残す。
const BRIEF_SET_USAGE = `使い方: 答えを docs/product/intake/<依頼>/answers.json に JSON（{ "rows": [ { "item": "B-04", "quote": "人の言葉そのまま" } ] }）で書き、intake brief set --id <依頼> --file <そのパス> で記録します（何件でも 1 回。行の欄は item・quote・answer・key・ask・via・source。quote のある行は人の言葉で、answer を省くと答えは引用の文。資料から読んだ行は "via": "agent" と answer と source、AI の補いの行は "via": "agent" と answer）。1 件だけの時は intake brief set --id <依頼> --item <項目> --via chat --quote "人の言葉そのまま" でも記録できます（--answer "…" を付けると、その文が人の発言の中にあるか、AI が見せた案への了承かを照合します。資料から読んだ時は --answer "…" --via agent --source <資料のパス>、AI の補いは --answer "…" --via agent）。台帳の行は根拠（人の言葉・資料）の記録で、AI が整理した文は intake brief outline で記録します。項目は ${BRIEF_ITEM_LIST}（ID か名前）。言葉の意味・仮定と未決は --key "<語・題>" で行を分けます。「分からない」は --answer 分からない [--ask "聞く相手"]。`;
// 次の手の文の中の、骨子の台帳の記録の仕方（主の例は答えのファイルの形。旗の形は「1 件だけの時」の控え）。verb は「記録し直して」などの結びの言葉。
const briefFileNext = (id, verb) => `答えのファイル（docs/product/intake/${id}/answers.json。形は { "rows": [ { "item": "<項目>", "answer": "…", "quote": "人の言葉そのまま" } ] }）に編集の道具で書いて intake brief set --id ${id} --file <そのパス> で${verb}（何件でも 1 回。1 件だけの時は intake brief set --id ${id} --item <項目> --answer "…" --via chat --quote "人の言葉そのまま" でもよい）`;
// 骨子の項目と、骨子の合意で閉じる依頼の台帳の問い（目的 → Q-01、範囲 → Q-02）。
const BRIEF_QUESTION_LINKS = Object.freeze([["B-01", "Q-01"], ["B-03", "Q-02"]]);
const BRIEF_ROUTE_FIELDS = ["quote", "humanEntryId", "humanEntryAt", "quoteSha256", "transcriptSha256", "answerSource", "quoteKind", "verifiedAt"];
const sameKey = (a, b) => cleanInline(String(a ?? "")).normalize("NFKC") === cleanInline(String(b ?? "")).normalize("NFKC");
const BRIEF_ORDER = "言い直しと問いで止まる → 答えを記録 → 骨子の合意 → 展開 → 残りを埋めて回答の画面";
// 骨子の合意で閉じた問いの経路（依頼の台帳の answeredVia の値）。人が骨子の 1 枚で項目に ○ を付けた合意の受領証（board の決定か、
// 会話の言葉の照合を通った物だけが作れる）を「人が答えた経路」として扱う。使える問いは下の 2 つ（目的・範囲）だけで、
// 承認の時に受領証と版を照らす（briefRouteCheck）。記録の欄を書き換えただけでは通らない。
export const BRIEF_ANSWER_VIA = "brief";
// 登録や変更をするかの問い。整理した骨子に writes がある時、骨子の 1 枚の範囲（B-03）の ○ で閉じる。答えの文は writes から作る。
const BRIEF_WRITES_QUESTION = "Q-21";
const briefWritesAnswer = (writes) => (writes.length ? `登録・変更する: ${writes.join("、")}` : "見るだけ（登録・変更はしない）");
// 使う人・端末・画面の状態の問い。使う人の事は骨子の 1 枚の「使われ方」で閉じるので、展開の後は、残りだけの文にする。
const BRIEF_USERS_QUESTION = Object.freeze({ id: "Q-20", rest: "端末と、必要な画面状態（通常・空・読込・エラー・権限不足・部分データ）は何ですか。" });
// 「何ができれば使えると言えるか」の依頼の問い。成功の姿が人の言葉で決まっている時、展開が骨子の合意で閉じる。
const BRIEF_SUCCESS_QUESTION = "Q-04";
const BRIEF_ROUTE_ITEMS = new Map([...BRIEF_QUESTION_LINKS.map(([itemId, questionId]) => [questionId, itemId]), [BRIEF_WRITES_QUESTION, "B-03"], [BRIEF_SUCCESS_QUESTION, "B-05"]]);
const BRIEF_ROUTE_QUESTION_LIST = BRIEF_QUESTION_LINKS.map(([, questionId]) => questionId).join("・");
const briefItemName = (itemId) => `${BRIEF_ITEMS.find((item) => item.id === itemId)?.label ?? itemId}（${itemId}）`;

// 表示用（intake show）: 展開の時に骨子の合意で閉じた目的・範囲の問いか。承認の可否はここでは決めない（briefRouteCheck が受領証と版を照らす）。
function closedByBrief(manifest, question) {
  return question?.answeredVia === BRIEF_ANSWER_VIA && BRIEF_ROUTE_ITEMS.has(String(question.id)) && question.closedBy?.gate === BRIEF_GATE
    && hasBriefLedger(manifest) && briefExpanded(manifest);
}

// 骨子の合意の受領証で、項目（B-01・B-03）に人が ○（ok）を付けているか（その項目の答えがちょうど 1 つで ok）。
function briefItemAgreed(receipt, itemId) {
  const checks = (Array.isArray(receipt?.checks) ? receipt.checks : []).filter((check) => check?.id === itemId);
  return checks.length === 1 && checks[0].answer === "ok";
}

// 骨子の合意の経路（answeredVia: brief）の問い 1 つを、受領証と版で確かめる。通らない時は理由の文、通る時は null。
// 通るのは次の全部が揃う時だけ: 問いが目的か範囲（Q-01・Q-02）／骨子の段を通る依頼で展開済み／今の台帳への有効な合意の受領証がある
// （無い・壊れている・古いは通らない）／受領証の版が展開した版と、問いを閉じた記録の版と同じ／受領証の項目の確かめで結ぶ項目が ok／
// 問いの答えが、合意した台帳のその項目の文と同じ。
function briefRouteProblem(manifest, question, agreement) {
  const itemId = BRIEF_ROUTE_ITEMS.get(String(question.id));
  if (!itemId) return `骨子の合意の経路（answeredVia: ${BRIEF_ANSWER_VIA}）を使えるのは ${BRIEF_ROUTE_QUESTION_LIST} だけです`;
  if (!agreement) return "この依頼は骨子の段を通る依頼ではなく、骨子の合意の受領証がありません";
  if (agreement.state === "none") return "骨子の合意の受領証がありません";
  if (agreement.state === "broken") return `骨子の合意の受領証（${agreement.path}）を読めないか、この依頼の骨子の合意の形ではありません`;
  if (agreement.state === "stale") return "骨子の合意の後に骨子の台帳が変わっています（合意が古い）";
  if (agreement.state === "revoked") return BRIEF_REVOKED_REASON;
  if (!briefExpanded(manifest)) return "展開（intake expand）がまだです";
  if (manifest.brief.expandedVersion !== agreement.version) return "今の骨子の合意の版が、展開した時の版と違います（展開の後に台帳を変えて合意を取り直した）";
  const closed = question.closedBy;
  if (!closed || closed.gate !== BRIEF_GATE || closed.item !== itemId || closed.briefVersion !== agreement.version) return "問いを閉じた記録（closedBy）が、今の骨子の合意（項目・版）と合いません";
  // 骨子の 1 枚の成功の姿の欄に人が書いた文で閉じた問いは、受領証に残ったその文と照らす（項目の ○ は無い）。
  if (String(question.id) === BRIEF_SUCCESS_QUESTION && closed.written === true) {
    const written = agreement.receipt?.briefSheet?.success?.text;
    return typeof written === "string" && cleanInline(written) && cleanInline(written) === cleanInline(String(question.answer ?? "")) ? null : "問いの答えが、骨子の 1 枚の成功の姿の欄に人が書いた文（受領証）と違います";
  }
  if (!briefItemAgreed(agreement.receipt, itemId)) return `骨子の合意の受領証の項目の確かめで、${briefItemName(itemId)}が ok ではありません`;
  if (String(question.id) === BRIEF_WRITES_QUESTION) {
    // 直しのある合意では、人が合意した骨子の写しの writes と照らす（今の骨子の writes は、合意の後に AI が変えられる）。
    const writes = (agreement.amended ? manifest.brief?.agreed?.outline : manifest.brief?.outline)?.writes;
    if (!Array.isArray(writes)) return "合意した骨子に、このアプリでの登録・変更（writes）がありません";
    return cleanInline(String(question.answer ?? "")) === briefWritesAnswer(writes) ? null : "問いの答えが、合意した骨子の登録・変更（writes）の文と違います";
  }
  const row = briefRows(manifest, itemId)[0];
  if (briefStatus(manifest).missingRequired.some((item) => item.id === itemId) || !row) return `骨子の${briefItemName(itemId)}に、人の言葉も資料の出どころもありません`;
  if (cleanInline(String(question.answer ?? "")) !== cleanInline(row.answer)) return `問いの答えが、合意した骨子の${briefItemName(itemId)}の文と違います`;
  return null;
}

// 直しのある骨子の合意の後の、違い 1 つの未決の候補（回答の画面で、依頼した人が選ぶ）。
// 「下に書く）」で終わる候補は、文が空だと答えた事に数えない（画面と取り込みの決まり）。
const BRIEF_AMEND_CANDIDATES = Object.freeze(["後のとおり", "前のまま", "書き直す（どう直すかを下に書く）"]);

// 骨子の合意が取り消されている時の理由の文（合意の後に、人が同じ版の骨子の 1 枚に合意でない答えを貼り、--from-reply が受領証を取り消した）。
const BRIEF_REVOKED_REASON = "骨子の合意は取り消されています（合意の後に、人が同じ骨子の 1 枚に × か ？ か直しの文を会話に貼ったか、board で差し戻した。一番新しい人の答えが合意ではない）";

// 承認の時の、骨子の合意の経路の問いの確かめ。passed: 問い ID → { item, briefVersion, receipt }、failures: [{ question, reason }]。
async function briefRouteCheck(root, manifest) {
  const routed = manifest.questions.filter((item) => item?.answeredVia === BRIEF_ANSWER_VIA);
  const passed = new Map(), failures = [];
  if (!routed.length) return { passed, failures, agreement: null };
  const agreement = hasBriefLedger(manifest) ? await readBriefAgreement(root, manifest) : null;
  for (const question of routed) {
    const reason = briefRouteProblem(manifest, question, agreement);
    if (reason) failures.push({ question, reason });
    else passed.set(question.id, { item: BRIEF_ROUTE_ITEMS.get(question.id), briefVersion: agreement.version, receipt: agreement.path });
  }
  return { passed, failures, agreement };
}

// 骨子の 1 枚で人が選んだ答えで埋めた観点の行（今は「権限」）の記録の置き場（要件の正本の組の、取り込みの記録の briefAgreements。展開が書く）。
const BRIEF_ASPECT_RECORD_PATH = `${UNIT_REQUIREMENT_DIRECTORY}取り込みの記録.json`;
const sameBriefAspect = (list, entry) => (Array.isArray(list) ? list : []).some((item) => item && ["id", "aspect", "value", "concern", "briefVersion"].every((key) => item[key] === entry[key]));

// 承認の時の、骨子の合意で埋めた観点の行の確かめ。骨子の合意の記録の 1 件ずつを、受領証と版と、人が選んだ答えで照らす。通らない理由の文の一覧を返す（空なら通る）。
// 行の中身（ID・観点・値・出どころの版）と記録が合うかは、要件の点検（requirements check と承認の止め）が見る。ここは記録の側を受領証で確かめる。
// - この依頼の記録: 依頼の記録（briefAspects）に同じ 1 件があり、今も有効な骨子の合意の受領証があり、その版が展開した版・記録の版と同じで、
//   受領証のその項目の答えが、記録の値と同じ選択肢（「分からない・ほかの人に聞く」でない）の時だけ通る。
// - ほかの依頼の記録（前の依頼が埋めた行）: その依頼の記録を読み、同じ確かめ（その依頼の記録・受領証・版・人が選んだ答え）をする。
//   その依頼の記録を読めない時は通らない。
// 人が補足を書いた時の値は「選んだ文（補足: 人の言葉）」（briefChoiceValue。展開が行と記録に書いた形と同じ）。
function briefAspectEntryProblem(owner, entry, agreement) {
  if (!sameBriefAspect(owner.briefAspects, entry)) return "その依頼の記録に、この行を骨子の合意で埋めた記録がありません（展開が書いた記録ではない）";
  if (agreement.state !== "valid") {
    return agreement.state === "none" ? "骨子の合意の受領証がありません" : agreement.state === "stale" ? "骨子の合意の後に骨子の台帳が変わっています（合意が古い）"
      : agreement.state === "revoked" ? BRIEF_REVOKED_REASON : `骨子の合意の受領証（${agreement.path}）を読めないか、その依頼の骨子の合意の形ではありません`;
  }
  if (owner.brief?.expandedVersion !== agreement.version || entry.briefVersion !== agreement.version) return "今の骨子の合意の版が、この行を埋めた時の版と違います";
  const sheet = briefOutlineState(owner).present ? briefSheet(owner, briefStatus(owner)) : { concerns: [] };
  const concern = sheet.concerns.find((item) => item.id === entry.concern && item.aspect === entry.aspect);
  const checks = (Array.isArray(agreement.receipt?.checks) ? agreement.receipt.checks : []).filter((check) => check?.id === entry.concern);
  const choice = concern && checks.length === 1 ? concern.choices.find((item) => item.value === checks[0].answer) : null;
  if (!choice || choice.ask === true || briefChoiceValue(choice.label, checks[0].note ? cleanInline(checks[0].note) : null) !== entry.value) {
    return `骨子の合意の受領証で人が選んだ答えが、記録の値「${cleanInline(String(entry.value ?? ""))}」と違います`;
  }
  return null;
}

async function briefAspectProblems(root, manifest) {
  let entries = [];
  try {
    const record = JSON.parse(await readFile(pathInside(root, BRIEF_ASPECT_RECORD_PATH), "utf8"));
    entries = Array.isArray(record?.briefAgreements) ? record.briefAgreements.filter((entry) => entry && typeof entry === "object") : [];
  } catch { return []; } // 記録が無い・読めない時は、骨子の合意で埋めた行として数える物が無い（そう書いた行は要件の点検が止める）。
  if (!entries.length) return [];
  // 今も出どころが「骨子の 1 枚で選んだ答え」の行の記録だけを照らす。断りの「次の手」のとおり行を未決に戻した後や、回答の画面で答え直した後は、
  // その行を骨子の答えとして数えない（要件の点検のほかの止めが見る）ので、残った古い記録で承認を止め続けない。文書を読めない時は全部を照らす。
  let claimed = null;
  try {
    const [{ parseRequirementSet, readRequirementSources }, { claimsBriefChoice }] = await Promise.all([import("./requirements-model.mjs"), import("./requirements-checks.mjs")]);
    const { definitions } = parseRequirementSet(await readRequirementSources(pathInside(root, UNIT_REQUIREMENT_DIRECTORY)));
    claimed = (id) => Object.hasOwn(definitions, id) && claimsBriefChoice(definitions[id].source);
  } catch { claimed = null; }
  const problems = [];
  // 依頼ごとの、依頼の記録と骨子の合意（同じ依頼の記録が何件あっても 1 回だけ読む）。この依頼は、渡された記録を使う。
  const owners = new Map([[String(manifest.id), { owner: manifest }]]);
  for (const entry of entries) {
    if (claimed && !claimed(String(entry.id ?? ""))) continue;
    const intakeId = String(entry.intake ?? "");
    const name = `${cleanInline(String(entry.id ?? ""))}（${cleanInline(String(entry.aspect ?? ""))}。依頼「${cleanInline(intakeId)}」）`;
    if (!owners.has(intakeId)) {
      let owner = null;
      // 依頼の名前は、依頼の記録のフォルダーの名前（1 階層）だけを受ける。
      try { if (/^[^\\/]+$/.test(intakeId) && intakeId !== "." && intakeId !== "..") owner = await readJson(pathInside(root, `docs/product/intake/${intakeId}/intake.json`)); } catch { owner = null; }
      owners.set(intakeId, { owner: owner && typeof owner === "object" && String(owner.id) === intakeId ? owner : null });
    }
    const found = owners.get(intakeId);
    if (!found.owner) { problems.push(`${name}: その依頼の記録を読めません`); continue; }
    try {
      found.agreement ??= hasBriefLedger(found.owner) ? await readBriefAgreement(root, found.owner) : { state: "none" };
      const problem = briefAspectEntryProblem(found.owner, entry, found.agreement);
      if (problem) problems.push(`${name}: ${problem}`);
    } catch { problems.push(`${name}: その依頼の記録と骨子の合意を照らせません（依頼の記録の形が違う）`); }
  }
  return problems;
}

// 次の手は、進める物だけを書く。骨子の合意を取り直しても、行を埋めた時の版と違うので進めない（展開は 1 回だけ）。
function briefAspectError(problems) {
  return new Error([
    `骨子の合意で埋めた行を、受領証と照らせません: ${problems.join("。")}。承認しません。`,
    `次の手: その行の値を空にして状態を「未決」にし、30-未決 に承認を止める未決を 1 件立てて、回答の画面で依頼した人に聞く（骨子の合意を取り直しても、行を埋めた時の版と違うので通らない）。`,
    "理由: 骨子の 1 枚で人が選んだ答えとして数えるのは、今も有効な骨子の合意の受領証があり、その版と、受領証で人が選んだ答えが、行を埋めた時の記録と同じ時だけです。出どころや記録を書いただけでは通りません。",
  ].join("\n"));
}

function briefRouteError(manifest, { failures }) {
  const ids = [...new Set(failures.map(({ question }) => String(question.id)))].join(", ");
  const reagree = hasBriefLedger(manifest) ? `骨子の合意を取り直す（approval page --session ${manifest.sessionId} --gate ${BRIEF_GATE} --write で骨子の 1 枚を作り直し、人に頁で選んで答えてもらう）。` : "";
  return new Error([
    `人に確かめ直す問い: ${ids}`,
    `次の手: ${reagree}取り直せない時（展開の後に台帳を変えた時など）は、台帳を展開した時の中身に戻すか、その問いの答えを 1 行ずつ「Q-01 の案: 答えの文」の形で人に見せ、人の言葉をもらって、その原文を${answerFileNext(manifest.id, "記録し直してください")}。`,
    `理由: ${failures.map(({ question, reason }) => `${question.id}: ${reason}`).join("。")}。骨子の合意で閉じた問い（answeredVia: ${BRIEF_ANSWER_VIA}）は、今も有効な骨子の合意の受領証（work/approvals/<作業記録>/${BRIEF_GATE}.json）があり、その版が展開した版と同じで、受領証の項目の確かめで結ぶ項目が ok の時だけ、人が答えた物として数えます。依頼の記録の経路の欄を書き換えただけでは通りません。`,
  ].join("\n"));
}

/**
 * 骨子の台帳の「あなたの言葉」の行（chat の照合の記録を持つ行）を、答えを記録した会話の記録で照らし直す（intake approve が問いの答えに
 * 使う reverifyHumanQuote と同じ）。依頼の記録は hook の保護の外なので、台帳の行を手で人の言葉の形に書き換えても、会話の記録に無い引用は通らない。
 * 骨子の 1 枚を作る時（approval page --gate brief）と、骨子の合意を記録する時（approval create --gate brief）に呼ぶ。全部の項目の行を見る。
 * 照らし直せない行があれば断る。答えの出どころ（人の言葉か、AI が見せた案への了承か）が記録と違う行も断る。
 */
export async function assertBriefRowsVerified(root, manifest) {
  const failures = [];
  for (const item of BRIEF_ITEMS) {
    for (const row of briefRows(manifest, item.id)) {
      if (rowProvenance(row) !== "human") continue;
      const result = await reverifyHumanQuote(root, { entryId: row.humanEntryId, quote: row.quote, answer: row.answer, questionId: item.id, questionText: item.hint,
        transcriptSha256: row.transcriptSha256, env: process.env });
      if (!result.ok) failures.push({ item, row, result });
      else if ((result.answerSource ?? null) !== (row.answerSource ?? null)) {
        failures.push({ item, row, result: { code: "answer-source-changed", reason: "答えの出どころ（人が言った言葉か、AI が見せた案への了承か）が、会話の記録と台帳の記録で違います。", next: null } });
      }
    }
  }
  if (!failures.length) return;
  const names = [...new Set(failures.map(({ item, row }) => `${item.id} ${item.label}${row.key ? `「${cleanInline(row.key)}」` : ""}`))].join("、");
  const first = failures[0].result;
  const detail = first.code === "autonomous" ? first.reason : `${first.reason}${first.causeReason ? `（${first.causeReason}）` : ""}`;
  const next = first.code === "autonomous" ? first.next
    : `その項目を会話で人に聞き直すか、前の答えを 1 行ずつ「B-02 の案: 答えの文」の形で人に見せて了承をもらい、${briefFileNext(manifest.id, "記録し直して")}から、骨子の 1 枚を作り直してください。`;
  throw new Error([
    `骨子の合意の頁を作れません: 骨子の台帳の「あなたの言葉」の行を、答えを記録した会話の記録で照らし直せません: ${names}。`,
    `次の手: ${next}`,
    `理由: ${detail}台帳（依頼の記録）を手で書き換えた行は、人の言葉として数えません。`,
  ].join("\n"));
}

// 骨子の段を通る依頼で、展開の前には使えないコマンド（要件の文書がまだ無い）。骨子の台帳の無い前の依頼には当てない。
async function assertBriefExpanded(root, manifest, command) {
  if (!hasBriefLedger(manifest) || briefExpanded(manifest)) return;
  throw new Error([
    `${command} は、骨子の合意と展開（intake expand）の後に使います（この依頼は骨子の段で、要件の文書がまだありません）。骨子の項目の答えは intake brief set で記録します。`,
    // 合意の状態と、今の版の骨子の 1 枚が作ってあるかを渡す（合意の後は展開の手、頁を渡した後は返事を待つ手を先頭にする）。
    `次の手: ${briefNextStep(manifest, briefStatus(manifest), await readBriefAgreement(root, manifest))}`,
  ].join("\n"));
}

// 骨子の段を通る依頼で、今の台帳への骨子の合意と展開が無ければ断る。骨子の台帳の無い前の依頼には当てない。
async function assertBriefAgreed(root, manifest, command) {
  if (!hasBriefLedger(manifest)) return;
  const agreement = await readBriefAgreement(root, manifest);
  const expanded = briefExpanded(manifest);
  if (agreement.state === "valid" && expanded) return;
  const reason = agreement.state === "none" ? "骨子の合意がありません"
    : agreement.state === "stale" ? "骨子の合意の後に骨子の台帳が変わっています（合意が古い）"
    : agreement.state === "revoked" ? BRIEF_REVOKED_REASON
    : agreement.state === "broken" ? `骨子の合意の受領証（${agreement.path}）を読めないか、この依頼の骨子の合意の形ではありません`
    : "骨子の合意はありますが、展開（intake expand）がまだです";
  throw new Error([
    `${command} を記録できません: この依頼は骨子の段を通る依頼で、${reason}。`,
    // 展開済みで合意が無い・古い時の後始末（骨子の文を合わせる・目的と範囲の問いの答え直し）は、briefNextStep の文に入っている。
    `次の手: ${briefNextStep(manifest, briefStatus(manifest), agreement)}`,
  ].join("\n"));
}

// intake brief set の引数を確かめる。台帳を読む前に断るので、どの失敗でも台帳は変わらない。
function briefSetInput(options) {
  const itemName = singleOption(options, "item", "--item");
  const item = briefItem(itemName);
  if (!item) throw new Error(`intake brief set の --item は骨子の項目の ID か名前です（指定: ${cleanInline(itemName).slice(0, 40) || "(無し)"}）。${BRIEF_SET_USAGE}`);
  // 台帳の行の文（--answer・--key・--ask・--source）は、骨子の 1 枚に出て、AI の補いの行は頁の答えの行の名前にもなる。頁に書けない字・見えない字
  // （サロゲートの片割れ・制御文字・ゼロ幅の字・向きを変える字）は、整理した骨子と同じ検査で断る（空白に直す前の値を見る。改行とタブは今までどおり空白に直す）。
  // --quote は人の発言と照らす文なので、ここでは見ない（人の言葉をそのまま記録する）。
  for (const [key, flag] of [["answer", "--answer"], ["key", "--key"], ["ask", "--ask"], ["source", "--source"]]) {
    const unsafe = unsafeCharacter(singleOption(options, key, flag));
    if (unsafe) throw new Error(`intake brief set の ${flag} に、頁に書けない字・見えない字があります: ${unsafe}。その字を消して書き直してください。台帳は変えていません。`);
  }
  const given = cleanInline(singleOption(options, "answer", "--answer"));
  const via = cleanInline(singleOption(options, "via", "--via")).toLowerCase();
  const actor = cleanInline(singleOption(options, "actor", "--actor"));
  const quote = singleOption(options, "quote", "--quote").trim();
  const source = cleanInline(singleOption(options, "source", "--source"));
  const key = cleanInline(singleOption(options, "key", "--key"));
  const ask = cleanInline(singleOption(options, "ask", "--ask"));
  // 人の言葉の記録（--via chat --quote）は --answer を省ける。省いた時、答えは引用の文そのまま（台帳の行は根拠の記録で、整理した文は書かない）。
  // 照合は変えない（引用が今の会話の人の発言にあるかを verifyHumanQuote が確かめる。--answer を付けた時の答えの照合も今までどおり）。
  // 値の無い --answer（旗だけ）と、--via agent で --answer の無い形は、今までどおり断る。
  const answer = given || (options.answer === undefined && via === "chat" && quote ? cleanInline(quote) : "");
  if (!answer) throw new Error(`intake brief set には --answer が要ります（省けるのは --via chat --quote "人の言葉そのまま" の時だけで、その時の答えは引用の文です）。${BRIEF_SET_USAGE}`);
  if (!via) throw new Error(`intake brief set には経路 --via（chat か agent）が要ります。${BRIEF_SET_USAGE}`);
  if (RESERVED_VIAS.includes(via)) throw new Error(`--via ${via} は intake brief set では使えません（骨子の項目の答えは会話の言葉か資料か AI の補いで記録し、骨子の合意を board か会話で行います）。${BRIEF_SET_USAGE}`);
  if (!ANSWER_VIAS.includes(via)) throw new Error(`--via は chat か agent です（指定: ${via.slice(0, 40)}）。${BRIEF_SET_USAGE}`);
  if (item.multiple && !key) throw new Error(`${item.label}（${item.id}）は行を複数持つ項目なので、--key "<語・題>" で行を指定してください（同じ --key の行は置き換えます）。`);
  if (!item.multiple && key) throw new Error(`${item.label}（${item.id}）は 1 行だけの項目なので、--key は指定できません（記録し直すと置き換えます）。`);
  const unknown = isUnknownAnswer(answer);
  if (ask && !unknown) throw new Error(`--ask（聞く相手）は、答えが「分からない」「未定」「未確認」の時だけ指定できます。`);
  if (via === "agent") {
    if (quote) throw new Error(`--quote は --via chat の時だけ指定できます（--via agent は人の言葉として数えません）。${HUMAN_ANSWER_RULE}`);
    if (actor && actor !== "agent") throw new Error(`--via agent の記録は actor を agent として残します。人の名（${actor.slice(0, 40)}）は付けられません。人が会話で言った言葉なら、--via chat --quote "人の言葉そのまま" で記録してください。`);
    return { item, answer, via, actor: "agent", key, ask, unknown, source };
  }
  if (source) throw new Error("--source（資料の出どころ）は --via agent の時だけ指定できます。人が会話で言った言葉は --via chat --quote で記録します。");
  if (!quote) throw new Error(`--via chat には、人が会話で言った言葉そのままの --quote が要ります。人がまだ答えていなければ、会話で聞いて止まり、人の言葉をもらってから記録してください。${BRIEF_SET_USAGE}`);
  return { item, answer, via, actor: actor || DEFAULT_HUMAN_LABEL, key, ask, unknown, quote };
}

function assertBriefLedger(manifest, command) {
  if (hasBriefLedger(manifest)) return;
  throw new Error(`${command} は、骨子の段を通る依頼（intake create の段 2・3 で作り、依頼の記録に骨子の台帳を持つ物）だけで使います。この依頼（${manifest.id}）には骨子の台帳がありません。`);
}

function briefSummary(manifest, agreement) {
  const status = briefStatus(manifest);
  return {
    version: briefVersion(manifest),
    withoutProvenance: status.withoutProvenance,
    askNext: status.missingRequired.map(({ id, label }) => ({ id, label })),
    // 整理した骨子（outline。AI の整理）が記録されているか。人の言葉としては数えない（withoutProvenance・askNext は台帳の行だけで決まる）。
    outline: briefOutlineState(manifest).present ? "recorded" : "none",
    agreement: { state: agreement.state, ...(agreement.decidedAt ? { decidedAt: agreement.decidedAt, via: agreement.via } : {}) },
    next: briefNextStep(manifest, status, agreement),
  };
}

/**
 * 骨子の台帳の項目に答えを書く（intake brief set）。
 * - --via chat --quote: 人が会話で言った言葉。今の会話の記録の人の発言と照合する（intake answer --via chat と同じ verifyHumanQuote）。
 * - --via agent --source <パス>: 資料から読んだ物（出どころは資料）。--via agent だけ: AI の補い。どちらも人の言葉として数えない。
 * 1 行だけの項目は置き換える。行を複数持つ項目（言葉の意味・仮定と未決）は --key の同じ行を置き換え、無ければ足す。
 */
export async function setIntakeBrief(root, options) {
  assertNoSecrets(JSON.stringify(options));
  if (options?.file !== undefined) return setIntakeBriefFromFile(root, options);
  const input = briefSetInput(options);
  const { manifest: before } = await resolveIntake(root, options.id);
  assertBriefLedger(before, "intake brief set");
  const sourceRecord = input.source ? await briefSourceRecord(root, input.source) : null;
  // 人の言葉の照合は台帳の lock の外で行う（intake answer と同じ）。AI の案の行の照合には項目の ID（B-NN）を使う。
  let verified = null, messages = new Map();
  if (input.via === "chat") {
    const checked = await verifyHumanQuotes(root, { items: [briefQuoteItem(input)], env: process.env });
    verified = checked.ok ? checked.results[0] : checked;
    if (!verified.ok) throw routeError("intake brief set --via chat を記録できません", verified);
    messages = checked.messages;
  }
  return withLockedIntake(root, options.id, async ({ path, manifest }) => {
    assertBriefLedger(manifest, "intake brief set");
    const dropped = [];
    const [row] = writeBriefRows(manifest, [{ input, verified, sourceRecord }], dropped);
    await writeJson(path, manifest);
    const agreement = await readBriefAgreement(root, manifest);
    console.log(JSON.stringify({ id: manifest.id, item: input.item.id, label: input.item.label, ...(input.key ? { key: input.key } : {}), via: input.via,
      provenance: rowProvenance(row), unknown: input.unknown, ...(row.quoteKind ? { quoteKind: row.quoteKind } : {}), ...briefNotQuoted(manifest, messages, [row]),
      ...await briefRecordedNote(root, manifest, messages, [row]), ...await briefLostWords(root, manifest, dropped), ...briefSummary(manifest, agreement) }, null, 2));
    return manifest;
  });
}

async function briefSourceRecord(root, source) {
  const sourcePath = pathInside(root, source, "brief source");
  let details;
  try { details = await stat(sourcePath); } catch { throw new Error(`資料（--source）が見つかりません: ${source}。案件の中のファイルのパスを指定してください。`); }
  if (!details.isFile()) throw new Error(`資料（--source）はファイルを指定してください: ${source}`);
  return { source: repoRelative(root, sourcePath), sourceSha256: sha256(await readFile(sourcePath)) };
}

const briefQuoteItem = (input) => ({ quote: input.quote, answer: input.answer, questionId: input.item.id, questionText: input.item.hint });
const briefRowName = (itemId, key) => `${itemId}${key ? `「${cleanInline(key)}」` : ""}`;

// 骨子の台帳に行を書く（lock の中で読み直した台帳に、確かめの済んだ行を順に入れる。ファイルへは呼ぶ側が 1 回だけ書く）。書いた行を返す。
// dropped を渡すと、置き換えで台帳から消えた行を { item, row, by（置き換えた行） } で足す。
function writeBriefRows(manifest, entries, dropped = []) {
  const now = timestamp();
  const brief = manifest.brief && typeof manifest.brief === "object" && !Array.isArray(manifest.brief) ? manifest.brief : emptyBrief(now);
  if (!brief.items || typeof brief.items !== "object" || Array.isArray(brief.items)) brief.items = {};
  const written = entries.map(({ input, verified, sourceRecord }) => {
    const row = {
      ...(input.key ? { key: input.key } : {}), answer: input.answer, unknown: input.unknown, ...(input.ask ? { ask: input.ask } : {}),
      via: input.via, recordedBy: input.actor, recordedAt: now, ...(sourceRecord ?? {}),
      ...(input.via === "chat" ? { quote: input.quote, humanEntryId: verified.entryId, humanEntryAt: verified.entryAt ?? null, quoteSha256: verified.quoteSha256,
        transcriptSha256: verified.transcriptSha256, answerSource: verified.answerSource, quoteKind: verified.quoteKind, verifiedAt: now } : {}),
    };
    const rows = Array.isArray(brief.items[input.item.id]) ? brief.items[input.item.id] : [];
    const stay = input.item.multiple ? rows.filter((entry) => !sameKey(entry?.key, input.key)) : [];
    for (const old of rows) if (!stay.includes(old)) dropped.push({ item: input.item, row: old, by: row });
    brief.items[input.item.id] = [...stay, row];
    return row;
  });
  brief.updatedAt = now;
  manifest.brief = brief;
  manifest.updatedAt = now;
  return written;
}

// 欠けに気づくための知らせ（出力に出すだけで、保存しない）。今回の行が指した人の発言ごとに、その発言の文のうち、骨子の台帳の
// どの行の引用にも入っていない文を出す。数えるのは、今の台帳（lock の中で書いた後）の、人の言葉の行の全部（前の呼び出しで記録した行と、
// ほかの発言を指す行を含む。今回置き換えられた古い行と、問いの台帳の行は数えない）。出力の rows は、その発言を指す行の名前。断らない（あいさつや頼みの文は記録しないのが正しい）。
const NOT_QUOTED_SENTENCES = 10;
const NOT_QUOTED_CHARS = 200;
function briefNotQuoted(manifest, messages, written) {
  const ledger = BRIEF_ITEMS.flatMap((item) => briefRows(manifest, item.id).map((row) => ({ item, row }))).filter(({ row }) => rowProvenance(row) === "human");
  const notQuoted = [], seen = new Set();
  for (const row of written) {
    if (rowProvenance(row) !== "human" || seen.has(row.humanEntryId) || !messages.has(row.humanEntryId)) continue;
    seen.add(row.humanEntryId);
    const pointing = ledger.filter((entry) => entry.row.humanEntryId === row.humanEntryId && entry.row.transcriptSha256 === row.transcriptSha256);
    // 覆いには、台帳の人の言葉の行の引用の全部を当てる（ほかの発言を指す行も）。同じ文を後の発言で言い直した時、その文の行は
    // 最も新しい発言を指すので、前の発言の同じ文を「引いていない」と数えないため。
    const { uncovered } = unquotedSentences(messages.get(row.humanEntryId), ledger.map((entry) => entry.row.quote));
    if (!uncovered.length) continue;
    notQuoted.push({ rows: pointing.map((entry) => briefRowName(entry.item.id, entry.row.key)), count: uncovered.length,
      sentences: uncovered.slice(0, NOT_QUOTED_SENTENCES).map((sentence) => (sentence.length > NOT_QUOTED_CHARS ? `${sentence.slice(0, NOT_QUOTED_CHARS)}…` : sentence)) });
  }
  const total = notQuoted.reduce((sum, entry) => sum + entry.count, 0);
  return { notQuoted, ...(total ? { notQuotedNote: `人の発言のうち、どの行にも引いていない文が ${total} 個あります。落とした答えが無いか確かめ、あれば記録し直してください（あいさつや頼みの文なら、そのままでよい）。` } : {}) };
}

// 人の発言が骨子の台帳に丸ごと入った時の印を付け、出力に足す欄を返す（会話の終わりの点検が、同じ答えを判断の台帳へもう一度求めないため）。
// 見るのは、今回の行が指した人の発言ごとに、その発言を指す台帳の人の言葉の行の引用（照合の通った物）だけ。引用に入らなかった文が
// 1 つでもある発言には印を付けない（今までどおり、会話の終わりの点検の候補になる）。台帳を書いた後に呼ぶ。
async function briefRecordedNote(root, manifest, messages, written) {
  const ledger = BRIEF_ITEMS.flatMap((item) => briefRows(manifest, item.id)).filter((row) => rowProvenance(row) === "human");
  const answers = [], seen = new Set();
  for (const row of written) {
    if (rowProvenance(row) !== "human" || seen.has(row.humanEntryId) || !messages.has(row.humanEntryId)) continue;
    seen.add(row.humanEntryId);
    const text = messages.get(row.humanEntryId);
    const quotes = ledger.filter((entry) => entry.humanEntryId === row.humanEntryId && entry.transcriptSha256 === row.transcriptSha256).map((entry) => entry.quote);
    answers.push({ transcriptSha256: row.transcriptSha256, entryId: row.humanEntryId, entryAt: row.humanEntryAt, text,
      leftover: unquotedSentences(text, quotes).uncovered, by: "brief" });
  }
  if (!answers.length) return {};
  const note = await markRecordedAnswers(root, answers);
  return note ? { decisionNote: note } : {};
}

// 台帳から消えた行（remove・置き換え）の人の言葉の扱い。出力に足す欄を返す。台帳を書いた後に呼ぶ。
// remove と置き換え（AI の補い・資料・同じ発言の別の文・人の別の発言のどれで置き換えても同じ）で、消えた引用の文が、残った行の引用でもう
// 覆われていなければ、記録済みの印を外して、その発言を未整理の候補に戻し、消えた言葉と候補の番号を出す。
// 人の別の発言での置き換えが、言い直しか別の決定かを道具は見分けない（落とさない側に倒し、言い直しなら skip の 1 回で片付けられるようにする）。
// 候補に戻せなかった時は、台帳は書いた後なので、消えた言葉を出力に出して終了コードを 1 にする。
const LOST_WORDS_NOTE = "人の言葉が台帳から消えた。判断の台帳に残す（別の決定なら decision add --kind <種類> --summary \"…\" --quote \"人の言葉\" --candidate <番号>）か、残さない理由を書く（言い直しなら decision skip --candidate <番号> --reason \"言い直し\"）。";
const lostWordsFailedNote = (words) => `人の言葉が台帳から消えたが、候補に戻せなかった。言葉は ${words.map((word) => `「${word}」`).join("、")}。decision add --kind <種類> --summary "…" --quote "人の言葉" で残す（言い直しで要らない時は decision skip --reason "言い直し"）。`;
async function briefLostWords(root, manifest, dropped) {
  const human = dropped.filter(({ row }) => rowProvenance(row) === "human" && typeof row.transcriptSha256 === "string");
  if (!human.length) return {};
  const sameEntry = (a, b) => a.humanEntryId === b.humanEntryId && a.transcriptSha256 === b.transcriptSha256;
  const groups = [];
  for (const { item, row } of human) {
    const group = groups.find((entry) => sameEntry(entry.row, row)) ?? groups[groups.push({ row, rows: [], quotes: [] }) - 1];
    group.rows.push(briefRowName(item.id, row.key));
    group.quotes.push(row.quote);
  }
  const ledger = BRIEF_ITEMS.flatMap((item) => briefRows(manifest, item.id)).filter((row) => rowProvenance(row) === "human");
  let reopened;
  try {
    reopened = await reopenRecordedAnswers(root, groups.map(({ row, quotes }) => ({ transcriptSha256: row.transcriptSha256, entryId: row.humanEntryId, entryAt: row.humanEntryAt,
      kept: ledger.filter((entry) => sameEntry(entry, row)).map((entry) => entry.quote), dropped: quotes })));
  } catch {
    // 覆いも確かめられなかった時は、消えた行の全部を「戻せなかった」として出す（落とさない側）。
    reopened = groups.map(() => ({ lost: true, candidate: null, decision: null, failed: true }));
  }
  const lost = groups.flatMap((group, at) => (reopened[at]?.lost ? [{ rows: group.rows, words: group.quotes, candidate: reopened[at].candidate,
    ...(reopened[at].decision ? { decision: reopened[at].decision } : {}) }] : []));
  const open = lost.filter((entry) => entry.candidate);
  const failed = groups.flatMap((group, at) => (reopened[at]?.failed ? group.quotes : []));
  if (failed.length) process.exitCode = 1;
  return { ...(lost.length ? { lostHumanWords: lost } : {}),
    ...(open.length ? { lostHumanWordsNote: `${LOST_WORDS_NOTE}候補: ${open.map((entry) => entry.candidate).join(", ")}` } : {}),
    ...(failed.length ? { lostHumanWordsFailed: lostWordsFailedNote(failed) } : {}) };
}

// 答えのファイルで、骨子の台帳に何件でも 1 回で記録する（intake brief set --id <依頼> --file <JSON のパス>）。
// 全部の行を確かめ、全部の引用の照合が通ってから、台帳を 1 回だけ書く。1 行でも断られたら台帳は変えず、答えのファイルも消さない。
async function setIntakeBriefFromFile(root, options) {
  const command = "intake brief set";
  assertFileAlone(options, command);
  const { manifest: before } = await resolveIntake(root, options.id);
  assertBriefLedger(before, command);
  const target = (row) => { const item = briefItem(row.item); return item ? briefRowName(item.id, item.multiple ? cleanInline(row.key ?? "").normalize("NFKC") : "") : null; };
  const { read, rows } = await readAnswerRows(root, before, options, { command, fields: BRIEF_FILE_FIELDS, required: ["item"], destination: target });
  const failures = [], entries = [];
  for (const [at, row] of rows.entries()) {
    const number = at + 1, name = target(row) ?? cleanInline(row.item).slice(0, 40);
    try {
      const input = briefSetInput(rowAsOptions(row));
      entries.push({ number, target: name, input, sourceRecord: input.source ? await briefSourceRecord(root, input.source) : null, verified: null });
    } catch (error) { failures.push({ number, target: name, reason: error.message }); }
  }
  // 人の言葉の照合は台帳の lock の外で、会話の記録の 1 回の読み取りで全部の行を照らす（発言の本文も同じ回で取る）。
  const chat = entries.filter((entry) => entry.input.via === "chat");
  let messages = new Map();
  if (chat.length) {
    const checked = await verifyHumanQuotes(root, { items: chat.map((entry) => briefQuoteItem(entry.input)), env: process.env });
    if (!checked.ok) throw fileRouteError(command, checked, failures, BRIEF_SET_USAGE);
    messages = checked.messages;
    chat.forEach((entry, at) => {
      const result = checked.results[at];
      if (result.ok) entry.verified = result; else failures.push({ number: entry.number, target: entry.target, reason: `${result.reason}次の手: ${result.next}` });
    });
  }
  if (failures.length) throw rowsRefused(command, read, failures, BRIEF_SET_USAGE);
  return withLockedIntake(root, options.id, async ({ path, manifest }) => {
    assertBriefLedger(manifest, command);
    const dropped = [];
    const written = writeBriefRows(manifest, entries, dropped);
    await writeJson(path, manifest);
    const agreement = await readBriefAgreement(root, manifest);
    // 出力は短い 1 つの JSON（行の本文を繰り返さない）。記録できたので、道具が答えのファイルを消す。
    console.log(JSON.stringify({ id: manifest.id,
      recorded: entries.map(({ number, input }, at) => ({ row: number, item: input.item.id, label: input.item.label, ...(input.key ? { key: input.key } : {}), via: input.via,
        provenance: rowProvenance(written[at]), ...(written[at].quoteKind ? { quoteKind: written[at].quoteKind } : {}) })),
      ...briefNotQuoted(manifest, messages, written), ...await briefRecordedNote(root, manifest, messages, written), ...await briefLostWords(root, manifest, dropped), file: await removeAnswerFile(read), ...briefSummary(manifest, agreement) }, null, 2));
    return manifest;
  });
}

/** 骨子の台帳の行を消す（intake brief remove --id <依頼> --item <項目> [--key "<語・題>"]）。 */
export async function removeIntakeBrief(root, options) {
  const itemName = singleOption(options, "item", "--item");
  const item = briefItem(itemName);
  if (!item) throw new Error(`intake brief remove の --item は骨子の項目の ID か名前です（${BRIEF_ITEM_LIST}）。`);
  const key = cleanInline(singleOption(options, "key", "--key"));
  if (item.multiple && !key) throw new Error(`${item.label}（${item.id}）は行を複数持つ項目なので、消す行を --key "<語・題>" で指定してください。`);
  if (!item.multiple && key) throw new Error(`${item.label}（${item.id}）は 1 行だけの項目なので、--key は指定できません。`);
  return withLockedIntake(root, options.id, async ({ path, manifest }) => {
    assertBriefLedger(manifest, "intake brief remove");
    const rows = briefRows(manifest, item.id);
    const kept = item.multiple ? rows.filter((entry) => !sameKey(entry.key, key)) : [];
    if (kept.length === rows.length) throw new Error(`消す行がありません: ${item.label}（${item.id}）${key ? `の「${key}」` : ""}。`);
    const now = timestamp();
    manifest.brief = { ...emptyBrief(now), ...(manifest.brief ?? {}), items: { ...(manifest.brief?.items ?? {}), [item.id]: kept }, updatedAt: now };
    manifest.updatedAt = now;
    await writeJson(path, manifest);
    const agreement = await readBriefAgreement(root, manifest);
    const lost = await briefLostWords(root, manifest, rows.filter((entry) => !kept.includes(entry)).map((row) => ({ item, row, by: null })));
    console.log(JSON.stringify({ id: manifest.id, removed: item.id, ...(key ? { key } : {}), ...lost, ...briefSummary(manifest, agreement) }, null, 2));
    return manifest;
  });
}

/** 骨子の台帳を読む（intake brief show）。項目ごとの内容・出どころと「出どころの無い項目」、合意の状態、次の手を出す。書かない。 */
export async function showIntakeBrief(root, options) {
  const { manifest } = await resolveIntake(root, options.id);
  assertBriefLedger(manifest, "intake brief show");
  const status = briefStatus(manifest);
  const agreement = await readBriefAgreement(root, manifest);
  const result = {
    id: manifest.id, session: manifest.sessionId, title: manifest.title, summary: manifest.summary, stage: briefExpanded(manifest) ? "expanded" : "brief",
    // quoteKind は、人の言葉の行の引用の種類（full 全文・line 1 行・sentence 文 1 つ・sentences 続いた文）。前の版で記録した行は null（記録なし）。
    // briefStatus の行は台帳の行（briefRows）と同じ順なので、順で引く。
    items: status.items.map((item) => { const stored = briefRows(manifest, item.id); return { id: item.id, label: item.label, hint: item.hint, required: item.required, provenance: item.provenance,
      rows: item.rows.map((row, at) => ({ ...(row.key ? { key: row.key } : {}), answer: row.answer, ...(row.unknown ? { unknown: true, ask: row.ask ?? null } : {}), provenance: row.provenance, source: row.provenanceText,
        ...(row.provenance === "human" ? { quoteKind: typeof stored[at]?.quoteKind === "string" ? stored[at].quoteKind : null } : {}) })) }; }),
    unknowns: status.unknowns,
    ...briefSummary(manifest, agreement),
  };
  console.log(JSON.stringify(result, null, 2));
  return result;
}

// ---- 整理した骨子（intake brief outline） ----

const OUTLINE_MAX_BYTES = 64 * 1024;
const OUTLINE_USAGE_LINE = `使い方: intake brief outline --id <依頼> --file <JSON のパス>（整理した骨子を記録する。ファイルは依頼の記録のフォルダー ${OUTLINE_FILE_EXAMPLE} に書く）、intake brief outline --id <依頼> --show（今の整理した骨子・頁の項目の ID・上限・足りない物を読む）。`;

// 整理した骨子の要約（出力用）。頁の項目の ID（S-01・B-02…・A-01…・C-01…）と、頁を作るのに足りない物。
function outlineSummary(manifest) {
  const status = briefStatus(manifest);
  const state = briefOutlineState(manifest);
  const sheet = briefSheet(manifest, status);
  return {
    recorded: state.present, file: manifest.brief?.outlineFile ?? null, updatedAt: manifest.brief?.outlineUpdatedAt ?? null,
    // 頁の項目（答えの ID と名前。会話に貼る答えの文と、--check 項目ID=答え が同じ ID を使う）。
    pageItems: sheet.items.map((item) => ({ id: item.id, kind: item.kind, name: item.name,
      ...(item.kind === "choice" ? { choices: item.choices.map((choice) => ({ value: choice.value, label: choice.label })) } : {}) })),
    // 頁を作るのに足りない物（空なら approval page --gate brief --write で骨子の 1 枚を作れる）。必須の項目の出どころの不足は askNext に出る。
    gaps: sheet.problems,
    // 道具が出す未決の行（台帳の「分からない」の行と、記録の無いデータ・成功の姿）のうち、整理した骨子の open でまだ言い直していない物
    // （item・key・道具の文・open に足す形）。空になるまで、頁を作れない。
    restate: unrestatedUnknowns(state.outline, status),
  };
}

/**
 * 整理した骨子（outline。AI が「こう受け取った」をまとめた文）を記録する（intake brief outline --id <依頼> --file <JSON のパス>）。
 * - ファイルは依頼の記録のフォルダー（docs/product/intake/<依頼>/）の下の .json に限る（要件の文書の置き場に書かせない。依頼の記録 intake.json は不可）。
 * - 形と上限を確かめ（normalizeOutline）、合わない時は、どこが違うかを 1 件ずつ言って断る（台帳は変えない）。
 * - outline の文は「AI の整理」で、人の言葉として数えない（出どころの数え方・必須の項目の判定は変えない）。outline は台帳の版に入る。
 */
export async function setIntakeBriefOutline(root, options) {
  assertNoSecrets(JSON.stringify(options));
  const file = singleOption(options, "file", "--file").trim();
  if (!file) throw new Error(`intake brief outline には --file <JSON のパス> か --show が要ります。${OUTLINE_USAGE_LINE}`);
  const { manifest: before } = await resolveIntake(root, options.id);
  assertBriefLedger(before, "intake brief outline");
  const directory = `docs/product/intake/${before.id}/`;
  const refuse = (reason) => new Error([`intake brief outline を記録できません: ${reason}。台帳は変えていません。`,
    `次の手: 整理した骨子を ${directory}outline.json に JSON で書き、intake brief outline --id ${before.id} --file ${directory}outline.json で記録してください。`].join("\n"));
  // 読み取り（場所・拡張子・大きさ・BOM・秘密の検査・JSON の失敗の文）は、答えのファイルと共通の関数（answer-input.mjs）。
  const { relativePath, parsed } = await readIntakeJsonFile(root, file, { intakeId: before.id, label: "整理した骨子のファイル", pathLabel: "brief outline", refuse,
    maxBytes: OUTLINE_MAX_BYTES, sizeHint: "。骨子は 1 枚に収まる量にしてください" });
  const { outline, problems } = normalizeOutline(parsed);
  if (!outline) {
    throw new Error([`intake brief outline を記録できません: 整理した骨子の形が合いません（${problems.length} 件）。台帳は変えていません。`,
      ...problems.map((problem) => `- ${problem}`), OUTLINE_USAGE, `次の手: ${relativePath} を直して、同じコマンドを打ち直してください。`].join("\n"));
  }
  return withLockedIntake(root, options.id, async ({ path, manifest }) => {
    assertBriefLedger(manifest, "intake brief outline");
    // open の item・key（台帳の「分からない」の行の言い直し）は、当たる行が台帳にある時だけ受ける（無い行の言い直しは、台帳を変えずに断る）。
    // askTo の名前は、台帳の人の言葉か資料の行に字面で出ている時だけ受ける（AI が作った名前を断る）。
    const openProblems = [...outlineOpenProblems(outline, briefStatus(manifest)), ...outlineAskProblems(outline, manifest)];
    if (openProblems.length) {
      throw new Error([`intake brief outline を記録できません: 整理した骨子の形が合いません（${openProblems.length} 件）。台帳は変えていません。`,
        ...openProblems.map((problem) => `- ${problem}。`), OUTLINE_USAGE, `次の手: ${relativePath} を直して、同じコマンドを打ち直してください（台帳の「分からない」の行は intake brief show --id ${manifest.id} の unknowns）。`].join("\n"));
    }
    const now = timestamp();
    const brief = manifest.brief && typeof manifest.brief === "object" && !Array.isArray(manifest.brief) ? manifest.brief : emptyBrief(now);
    if (!brief.items || typeof brief.items !== "object" || Array.isArray(brief.items)) brief.items = {};
    brief.outline = outline;
    brief.outlineFile = relativePath;
    brief.outlineUpdatedAt = now;
    brief.updatedAt = now;
    manifest.brief = brief;
    manifest.updatedAt = now;
    await writeJson(path, manifest);
    const agreement = await readBriefAgreement(root, manifest);
    const result = { id: manifest.id, ...outlineSummary(manifest),
      note: "整理した骨子の文は「AI の整理」で、人の言葉として数えません（出どころは台帳の行の人の言葉と資料だけで決まります）。", ...briefSummary(manifest, agreement) };
    console.log(JSON.stringify(result, null, 2));
    return manifest;
  });
}

/** 今の整理した骨子を読む（intake brief outline --id <依頼> --show）。書かない。形・上限・頁の項目の ID・足りない物を出す。 */
export async function showIntakeBriefOutline(root, options) {
  const { manifest } = await resolveIntake(root, options.id);
  assertBriefLedger(manifest, "intake brief outline");
  const state = briefOutlineState(manifest);
  const agreement = await readBriefAgreement(root, manifest);
  const result = {
    id: manifest.id, session: manifest.sessionId, title: manifest.title,
    ...(state.present && !state.outline ? { broken: state.problems } : {}),
    ...outlineSummary(manifest),
    fileExample: OUTLINE_FILE_EXAMPLE.replace("<依頼>", manifest.id),
    shape: { headline: "2〜4 文（必須）", flow: Object.fromEntries(OUTLINE_FLOW_KEYS.map((key) => [key, `${OUTLINE_FLOW_LABELS[key]}（必須・短い句）`])),
      sketch: { caption: "…", columns: ["列の名前"], rows: [["行の文（数字は架空）"]], note: "…" }, scope: { in: ["やること（1 件以上）"], out: ["やらないこと"] },
      items: { "B-01": "目的の整理した文", "B-05": "成功の姿", "B-06": "言葉の意味", "B-04": "データ", "B-07": "前提（人が言った物）" },
      assumptions: [{ text: "AI が置いた仮定（人が言っていない事）", why: "置いた理由" }],
      concerns: [{ question: "決めると作る物が変わる点", note: "なぜ気になったか", options: [{ label: "選択肢", effect: "選ぶと変わること" }] }],
      open: [{ text: "まだ決まっていないこと", ask: "聞く相手", item: "道具が出す未決の行（台帳に「分からない」と記録した事と、記録の無いデータ B-04・成功の姿 B-05）を言い直す 1 件に付ける、その項目の ID（例 B-05・B-06）。道具の行は必ず言い直す（言い直しが要る行は restate）。AI が足す未決には付けない", key: "行が複数の項目（B-06・B-07）を言い直す時の、台帳の行の語・題（例 異常）" }] },
    limits: OUTLINE_LIMITS, usage: OUTLINE_USAGE,
    ...briefSummary(manifest, agreement),
    // 今の整理した骨子の中身（無ければ null）。
    outline: state.present ? manifest.brief.outline : null,
  };
  console.log(JSON.stringify(result, null, 2));
  return result;
}

const tableCell = (value) => String(value ?? "").replace(/\r?\n/g, " ").replaceAll("|", "／").trim() || "—";
// 展開した文書に書く出どころ（骨子の合意と分かる形。人の言葉の原文は依頼の記録と骨子の合意の受領証が持つ）。
function briefSourceNote(brief, row) {
  const kind = rowProvenance(row);
  const from = kind === "human" ? "依頼した人の言葉" : kind === "source" ? `資料 ${cleanInline(row.source)}` : "AI の補い";
  return `骨子の合意 ${brief.agreedDate}（${from}）`;
}

// 展開した文書に添える根拠（合意した整理の文の元になった、人の言葉・資料）。AI の補いの行は根拠に数えない。
function briefEvidenceNote(rows) {
  const parts = (Array.isArray(rows) ? rows : []).map((row) => {
    const kind = rowProvenance(row);
    const key = row.key ? `${cleanInline(row.key)}: ` : "";
    if (kind === "human") return row.answerSource === "assistant" ? `${key}AI が見せた案「${cleanInline(row.answer)}」への依頼した人の了承「${cleanInline(row.quote)}」` : `${key}依頼した人の言葉「${cleanInline(row.quote)}」`;
    return kind === "source" ? `${key}資料 ${cleanInline(row.source)}` : null;
  }).filter(Boolean);
  return parts.length ? parts.join("、") : "記録なし";
}
// 合意した整理の文の出どころ（骨子の合意で人が確かめた文と分かる形に、根拠を添える）。
const briefSheetSource = (brief, rows) => `骨子の合意 ${brief.agreedDate} で確かめた文（根拠: ${briefEvidenceNote(rows)}）`;
const flowText = (flow) => OUTLINE_FLOW_KEYS.map((key) => `${OUTLINE_FLOW_LABELS[key]} ${String(flow[key]).replaceAll("\n", "・")}`).join("／");

// 目的と範囲の文書の「背景と目的」「範囲」「利用者と関係者」に、合意した骨子の文を入れる（雛形の「未確定」を置き換える）。
// 整理した骨子（outline）のある合意では、人が骨子の 1 枚で確かめた整理の文（ひとこと・目的・使われ方・やること・やらないこと）を入れ、根拠の人の言葉を添える。
// 整理した骨子の無い合意（この形の前の版で記録した合意）では、台帳の行の文を入れる。
function withBriefProduct(content, brief) {
  let text = String(content).replace(/\r\n/g, "\n");
  const replace = (from, to, what) => {
    if (!text.includes(from)) throw new Error(`目的と範囲の文書の雛形の「${what}」の節の形が変わっていて、骨子の文を入れられません。雛形（harness/templates/requirements-v3/product.md）を確かめてください。`);
    text = text.replace(from, () => to);
  };
  const sheet = brief.sheet;
  replace("## 背景と目的\n\n未確定\n", sheet
    ? `## 背景と目的\n\n${sheet.headline}\n\n${sheet.purpose ? `${sheet.purpose}\n\n` : ""}出どころ: ${briefSheetSource(brief, brief.rows("B-01"))}\n`
    : `## 背景と目的\n\n${cleanInline(brief.purpose.answer)}\n\n出どころ: ${briefSourceNote(brief, brief.purpose)}\n`, "背景と目的");
  replace("| 呼び名 | 役割 | 人数 | 使う場面 |\n|---|---|---|---|\n| 未確定 | 未確定 | 未確定 | 未確定 |", sheet
    ? `出どころ: ${briefSheetSource(brief, brief.rows("B-02"))}\n\n| 呼び名 | 役割 | 人数 | 使う場面 |\n|---|---|---|---|\n| ${tableCell(sheet.flow.who)} | — | — | ${tableCell(OUTLINE_FLOW_KEYS.slice(1).map((key) => `${OUTLINE_FLOW_LABELS[key]} ${sheet.flow[key]}`).join("／"))} |`
    : `出どころ: ${briefSourceNote(brief, brief.users)}\n\n| 呼び名 | 役割 | 人数 | 使う場面 |\n|---|---|---|---|\n| ${tableCell(brief.users.answer)} | — | — | 骨子の合意のとおり |`, "利用者と関係者");
  replace("| 範囲 | 作る・作らない | 理由 |\n|---|---|---|\n| 未確定 | 未確定 | 未確定 |", sheet
    ? `出どころ: ${briefSheetSource(brief, brief.rows("B-03"))}\n\n| 範囲 | 作る・作らない | 理由 |\n|---|---|---|\n${[
      ...sheet.scope.in.map((entry) => `| ${tableCell(entry)} | 作る | 骨子の合意で確かめた |`), ...sheet.scope.out.map((entry) => `| ${tableCell(entry)} | 作らない | 骨子の合意で確かめた |`)].join("\n")}`
    : `出どころ: ${briefSourceNote(brief, brief.scope)}\n\n| 範囲 | 作る・作らない | 理由 |\n|---|---|---|\n| ${tableCell(brief.scope.answer)} | 文のとおり | 骨子の合意 |`, "範囲");
  // 答える人: 骨子の 1 枚の「誰に確かめるか」で、依頼した人のほかの人が選ばれた時だけ、その人の行と「主に読むまとまり」の列を足す
  // （細かい業務の決まりの人には、この依頼のまとまりを書く）。選ばれていない時は、雛形のまま（依頼した人の 1 行）。
  const people = new Map();
  for (const entry of sheet?.askTo ?? []) if (entry.kind === "named" || entry.kind === "other") people.set(entry.who, [...(people.get(entry.who) ?? []), entry]);
  // 骨子で決まった聞く相手（気になった点の補足で名指しした人・まだ決まっていないことの聞く相手）のうち、上で選ばれていない人。
  const agreedOnly = (sheet?.agreedAnswerers ?? []).filter((name) => !people.has(name));
  if (people.size || agreedOnly.length) {
    const table = /\| 呼び名 \| 答える範囲 \| 答え方 \|\n\|---\|---\|---\|\n(\| 依頼した人 \|[^\n]*\|)\n/;
    if (!table.test(text)) throw new Error("目的と範囲の文書の雛形の「答える人」の節の形が変わっていて、骨子で選ばれた答える人を入れられません。雛形（harness/templates/requirements-v3/product.md）を確かめてください。");
    const topicOf = (id) => OUTLINE_ASK_TOPICS.find((topic) => topic.id === id);
    const rows = [...people].map(([who, entries]) => `| ${tableCell(who)} | ${entries.map((entry) => `${entry.topic}${topicOf(entry.id)?.detail ? `（${topicOf(entry.id).detail}）` : ""}`).join("、")}（骨子の合意で、依頼した人が「この人に確かめる」と選んだ） | 回答の画面 | ${entries.some((entry) => topicOf(entry.id)?.key === "rules") ? tableCell(brief.unit) : "—"} |`);
    // 依頼した人の行からは、ほかの人に渡した重い観点を外す（2 人が同じ範囲を持つと、どちらに聞くのか読めない）。
    const handed = new Set([...people.values()].flat().flatMap((entry) => topicOf(entry.id)?.aspects ?? []));
    const ownScope = `依頼の目的・範囲と、非機能の重い観点（${HEAVY_NON_FUNCTIONAL_ASPECTS.filter((aspect) => !handed.has(aspect)).join("・")}）`;
    rows.push(...agreedOnly.map((who) => `| ${tableCell(who)} | 骨子でまだ決まっていない事のうち、聞く相手がこの人の物（骨子の合意で、依頼した人が、この人に聞くと書いたか、聞く相手として見て合意した） | 回答の画面 | — |`));
    text = text.replace(table, () => `| 呼び名 | 答える範囲 | 答え方 | 主に読むまとまり |\n|---|---|---|---|\n| 依頼した人 | ${ownScope} | 回答の画面 | — |\n${rows.join("\n")}\n`);
  }
  return text;
}

// 最初の要求の文書の「説明」の節の終わりに、合意した骨子の文を足す。
// 整理した骨子のある合意では、人が確かめた整理の文（根拠つき）と、人が骨子で確かめた前提（○ の仮定）と、人が選んだこと（気になった点の答え）を入れる。
// どれも説明の文（箇条書き）で、要求・業務の決まり・非機能の行にはしない（人が確かめた物なので、回答の画面の「AI が足したこと」に確かめていない行として出さない）。
// 行頭に ID を置かない（骨子の 1 枚の項目の ID は文書に書かない。受入条件の読み取りが、節の外の受入条件の定義と見なすのも避ける）。
function withBriefDescription(content, brief) {
  const text = String(content).replace(/\r\n/g, "\n");
  const mark = "\n## 業務での使われ方";
  if (!text.includes(mark)) throw new Error("要求の文書の雛形の「業務での使われ方」の節が見つからず、骨子の文を入れられません。雛形（harness/templates/requirements-v3/requirement.md）を確かめてください。");
  const sheet = brief.sheet;
  const lines = !sheet ? [
    // 行頭の語に数字と「:」を続けない（受入条件の読み取りが、節の外の受入条件の定義と見なすため）。
    "骨子の合意で決めたこと。", "",
    `- 目的: ${cleanInline(brief.purpose.answer)}（出どころ: ${briefSourceNote(brief, brief.purpose)}）`,
    `- 使う人と場面: ${cleanInline(brief.users.answer)}（出どころ: ${briefSourceNote(brief, brief.users)}）`,
    `- 範囲: ${cleanInline(brief.scope.answer)}（出どころ: ${briefSourceNote(brief, brief.scope)}）`, "",
  ] : [
    `骨子の合意で決めたこと（骨子の合意 ${brief.agreedDate} で、依頼した人が骨子の 1 枚で確かめた文。括弧の中は根拠）。`, "",
    `- ひとことで言うと: ${sheet.headline}`,
    `- 使う人と場面: ${flowText(sheet.flow)}（根拠: ${briefEvidenceNote(brief.rows("B-02"))}）`,
    `- 今回やること: ${sheet.scope.in.join("、")}（根拠: ${briefEvidenceNote(brief.rows("B-03"))}）`,
    ...(sheet.scope.out.length ? [`- 今回やらないこと: ${sheet.scope.out.join("、")}`] : []),
    ...sheet.received.map((entry) => `- ${entry.label}: ${entry.text}（根拠: ${briefEvidenceNote(brief.rows(entry.id))}）`),
    ...(sheet.success ? [`- 成功の姿: ${sheet.success}（依頼した${BRIEF_SUCCESS_WRITTEN}）`] : []),
    ...(sheet.writes ? [`- ${OUTLINE_WRITES_LABEL}: ${sheet.writes.length ? sheet.writes.join("、") : OUTLINE_WRITES_NONE}`] : []), "",
    ...(sheet.assumptions.length ? ["人が骨子で確かめた前提（AI が置いた仮定を骨子の 1 枚に出し、依頼した人が合っていると答えた物。確かめ済みなので聞き直さない）。", "",
      ...sheet.assumptions.map((entry) => `- ${entry.text}`), ""] : []),
    ...(sheet.chosen.length ? ["骨子の合意で人が選んだこと（AI が気になった点に、依頼した人が骨子の 1 枚で選んだ答え。決まったこと）。", "",
      ...sheet.chosen.map((entry) => `- ${entry.question} → ${entry.label}${entry.note ? `（補足: ${entry.note}）` : ""}`), ""] : []),
  ];
  return text.replace(mark, () => `\n${lines.join("\n")}${mark}`);
}

// 骨子の未決の題: 問いの文だけにする（終わりの句点は外す。印は、未決の行を書く所が足す）。
const briefQuestionTitle = (text) => cleanInline(String(text ?? "")).replace(/[。．\s]+$/, "");

// 展開に使う、合意した整理（整理した骨子と、受領証の項目ごとの答え）。整理した骨子の無い合意（前の版の合意）では null。
// ○ の仮定は人が骨子で確かめた前提、気になった点の答えは人が選んだこと。「分からない・ほかの人に聞く」を選んだ点と、まだ決まっていないことは未決の行にする。
function agreedBriefSheet(manifest, status, agreement) {
  if (!briefOutlineState(manifest).present) return null;
  const sheet = briefSheet(manifest, status);
  // 直しのある合意で整理した骨子が変わっている時: 受領証の項目ごとの答えは、合意した骨子（写し）の項目で確かめる（直した骨子で増えた・変わった項目に、
  // 人の答えは無い。違いは、展開が 1 件ずつ未決にして人に確かめる）。気になった点は、合意した骨子と同じである事を展開が先に確かめている。
  const agreedSheet = agreement.amended ? briefSheet({ ...manifest, brief: { ...manifest.brief, outline: manifest.brief.agreed.outline } }, status) : sheet;
  const agreedItems = agreedSheet.items;
  const stop = (reason) => new Error([`intake expand を実行できません: ${reason}。要件の文書は作っていません。`, `次の手: ${briefStepText(BRIEF_STEPS.page, manifest)}。${briefStepText(BRIEF_STEPS.reply, manifest)}。`].join("\n"));
  if (sheet.problems.length) throw stop(`整理した骨子（outline）が骨子の 1 枚を作れる形ではありません（${sheet.problems.join("／")}）`);
  const checks = Array.isArray(agreement.receipt?.checks) ? agreement.receipt.checks : [];
  const answerOf = (id) => { const found = checks.filter((check) => check?.id === id); return found.length === 1 ? found[0] : null; };
  for (const item of agreedItems) {
    const check = answerOf(item.id);
    // 誰に確かめるか: 答えの無い事は、依頼した人（道具の既定。前の版の合意と、会話の言葉の道で省いた合意）。AI の仮の割り当てがある骨子では、答えが要る。
    if (item.ask === true) {
      if (!check && !briefAskOmittable(agreedSheet)) throw stop(`骨子の合意の受領証（${agreement.path}）に、誰に確かめるか（${item.name}）の答えがありません`);
      if (check && !item.choices.some((choice) => choice.value === check.answer)) throw stop(`骨子の合意の受領証（${agreement.path}）の、誰に確かめるか（${item.name}）の答えが、頁の選択肢のどれでもありません`);
      continue;
    }
    if (item.kind === "check" && check?.answer !== "ok") throw stop(`骨子の合意の受領証（${agreement.path}）の項目の確かめで、${item.id} ${item.name} が ok ではありません`);
    if (item.kind === "choice" && !item.choices.some((choice) => choice.value === check?.answer)) throw stop(`骨子の合意の受領証（${agreement.path}）に、気になった点 ${item.id} ${item.name} の答えがありません`);
  }
  // 骨子の 1 枚で、依頼した人が見て合意した・自分で書いた聞く相手（合意した骨子と受領証から）。
  const askTo = briefAskAnswers(agreedSheet, checks);
  const agreedOutline = agreement.amended ? manifest.brief.agreed.outline : manifest.brief.outline;
  const agreedAnswerers = briefAgreedAnswerers(agreedOutline, checks, askTo.filter((entry) => entry.kind === "named" || entry.kind === "other").map((entry) => entry.who), (note, names) => namedAnswerers(note, names, null));
  const concerns = sheet.concerns.map((entry) => {
    const check = answerOf(entry.id);
    const choice = entry.choices.find((item) => item.value === check.answer);
    // aspect: 気になった点の印（今は「権限」だけ）。印の付いた点の答えは、展開が要件の文書のその観点の行に入れる（options は、その点の選択肢の文）。
    return { id: entry.id, question: entry.question, label: choice.label, ask: choice.ask === true, note: check.note ? cleanInline(check.note) : null, answerer: choice.ask === true ? agreedAnswerers.notes.get(entry.id) ?? null : null,
      aspect: entry.aspect ?? null, options: entry.choices.filter((item) => item.ask !== true).map((item) => item.label) };
  });
  // 成功の姿: 人が骨子の 1 枚の欄に書いた文があれば、それを成功の姿として使い、同じ問いの未決（台帳に行が無い事と、その言い直し）を立てない。
  const written = agreement.receipt?.briefSheet?.success;
  const success = agreedSheet.success && typeof written?.text === "string" && cleanInline(written.text) ? cleanInline(written.text) : null;
  const answeredHere = (entry) => Boolean(success) && entry.item === BRIEF_SUCCESS_ITEM.id && !entry.key;
  return {
    headline: sheet.headline, purpose: sheet.received.find((entry) => entry.id === "B-01")?.text ?? null, flow: sheet.flow, scope: sheet.scope,
    received: sheet.received.map((entry) => ({ id: entry.id, label: entry.label, text: entry.text })),
    assumptions: sheet.assumptions.map((entry) => ({ text: entry.text })),
    chosen: concerns.filter((entry) => !entry.ask),
    // 誰に確かめるか（4 つの事ごとの答える人）。展開が、答える人の表・重い観点の行と未決の「答える人」に書く。
    askTo,
    // 骨子で決まった聞く相手のうち、「誰に確かめるか」で選ばれていない人（答える人の表に、展開が行を足す）。
    agreedAnswerers: agreedAnswerers.names.filter((name) => !askTo.some((entry) => (entry.kind === "named" || entry.kind === "other") && entry.who === name)),
    // 人が骨子の 1 枚の成功の姿の欄に書いた文（受領証に残った物。無ければ null）と、このアプリでの登録・変更（整理した骨子に writes がある時だけ）。
    // writes は、人が合意した骨子（直しのある合意では写し）の物。合意の後に AI が足した・変えた writes では、問いを閉じない（違いは骨子の直しの未決になる）。
    success, writes: Array.isArray(agreedSheet.writes) ? agreedSheet.writes : null,
    // 台帳の「分からない」の行のうち、整理した骨子の open が言い直していない物（言い直した物は、下の unknowns に AI の文で 1 件だけ入る。2 件にしない）。
    ledgerUnknowns: status.unknowns.filter((entry) => !answeredHere(entry) && !sheet.open.some((open) => open.restates && open.item === entry.item && cleanInline(open.key ?? "") === cleanInline(entry.key ?? ""))),
    unknowns: [
      // 題は問いの文だけ（答える人が読んで、何を答えるかが分かる文）。経緯（骨子で誰が何と答えたか・聞く相手）は、困ることの後ろに 1 文で置く。
      ...concerns.filter((entry) => entry.ask).map((entry) => ({ title: briefQuestionTitle(entry.question),
        trouble: `決まらないと、作る物が変わる。依頼した人は、骨子の 1 枚のこの点に『${entry.label}${entry.note ? `。${entry.note}` : ""}』と答えました（聞く相手: ${entry.answerer ?? "未定"}）`,
        // 補足で 1 人だけ名指しされた、骨子に出ている人は、その人が答える。候補は、骨子の 1 枚で見せた選択肢の文（「分からない・ほかの人に聞く」は除く）。
        ...(entry.answerer ? { answerer: entry.answerer } : {}), candidates: entry.options,
        // 印の付いた点は、この未決の行 1 件が観点の未決を兼ねる（観点の行を別に立てない）。候補は、骨子の 1 枚で見せた選択肢の文。
        ...(entry.aspect ? { aspect: entry.aspect, candidates: entry.options } : {}) })),
      // 整理した骨子の「まだ決まっていないこと」（頁に出した文と聞く相手のまま。台帳の行を言い直した物は、聞く相手が open に無ければ台帳の行の物）。
      ...sheet.open.filter((entry) => entry.from === "outline" && !answeredHere(entry)).map((entry) => ({ ...(entry.restates && entry.item ? { item: entry.item, ask: entry.ask || null, ...(entry.key ? { key: entry.key } : {}) } : {}), title: briefQuestionTitle(entry.text), trouble: `決まらないと、作るものを決められない。骨子の 1 枚の「まだ決まっていないこと」に出した事です（聞く相手: ${entry.ask || "未定"}）`,
        // 聞く相手が、骨子の 1 枚に出て合意した人なら、その人が答える。
        ...(agreedAnswerers.open.has(cleanInline(String(entry.ask ?? ""))) ? { answerer: cleanInline(String(entry.ask)) } : {}) })),
    ],
  };
}

/**
 * 直しのある合意（人が骨子の 1 枚で ○ に直しを書き、「この直しを入れて進める」を選んだ合意）の後の、合意した骨子と直した骨子の違い（書かない）。
 * 直しの無い合意では null。次の時は、要件の文書を作らずに断る（投げる）。
 * - 直しを書いた項目のどれかに、当たる欄の違いが 1 つも無い（直しの入れ忘れ。空白だけの書き換えは違いに数えない）
 * - 違いが上限（OUTLINE_AMEND_LIMIT）を超える（一言の直しの範囲を超えている。もう一度骨子の 1 枚を見せる）
 * - 気になった点（人が選んで答えた問い）が変わっている（選んだ答えを当てられない。見せ直す）
 * 違いは欄ごとに全部返す（AI が頼まれずに変えた所も。asked が、その欄に当たる直しを書いた項目）。展開が、違い 1 つずつを、依頼した人が答える未決にする。
 */
// 違い 1 つずつの、依頼した人が答える未決（題と困ること）。展開が未決の一覧に書き、依頼の承認が、同じ文を作り直して一覧の行と照らす。
function briefAmendUnknowns(differences) {
  const amendList = (parts) => (parts.length ? parts.join("、") : "（なし）");
  return differences.map((entry) => ({ amend: true, candidates: BRIEF_AMEND_CANDIDATES,
    trouble: `あなたが見ていない文のまま作ると、作る物がずれる【前】${entry.before}【後】${entry.after}【足した物】${amendList(entry.shownAdded ?? entry.added ?? [])}【消した物】${amendList(entry.shownRemoved ?? entry.removed ?? [])}`,
    title: entry.asked.length ? `『${entry.label}』に、あなたの直し『${entry.asked.map((item) => item.note).join("』『")}』を入れました。これでよいですか` : `『${entry.label}』で、あなたの直しに無い所を AI が変えました。これでよいですか` }));
}

/**
 * 依頼の承認の時の、骨子の直しの問いの確かめ。依頼の記録の brief.amended には頼らず、合意の受領証の直しと、合意した骨子の写しと今の骨子の違いを
 * 数え直す（記録を消す・未決の ID を抜くだけでは外れない）。違い 1 つずつに、展開が書いたのと同じ題と困ることの未決が正本に在り、
 * 依頼した人の、照合の通った回答の画面の決まった答えで閉じている事を求める。
 * @returns {Promise<{ error: Error|null, amended: object|null }>} amended は、数え直した違いと、見つけた未決の ID（文書に残った文の確かめに渡す）
 */
async function briefAmendRowCheck(root, manifest, issuesLib) {
  const none = { error: null, amended: null };
  if (!hasBriefLedger(manifest)) return none;
  const agreement = await readBriefAgreement(root, manifest);
  let amend;
  try { amend = briefAmendPlan(manifest, agreement); } catch (error) {
    return { error: new Error(`intake approve を記録できません: 骨子の直しを数え直せません（${String(error.message).split("\n")[0]}）。承認は記録していません。`), amended: null };
  }
  if (!amend || !amend.differences.length) return none;
  const states = await issuesLib.briefAmendRowStates(root, manifest, briefAmendUnknowns(amend.differences));
  const amended = { agreedVersion: amend.agreedVersion, version: agreement.version,
    diffs: amend.differences.map((entry) => ({ field: entry.field, label: entry.label, before: entry.before, after: entry.after, added: entry.added, removed: entry.removed, asked: entry.asked.map((item) => item.id) })),
    issues: states.map((entry) => entry.id) };
  const of = (state) => states.filter((entry) => entry.state === state);
  const head = (text) => `intake approve を記録できません: ${text}承認は記録していません。`;
  const rows = (list) => list.map((entry) => entry.row);
  if (of("missing").length) return { amended, error: new Error([head(`骨子の直しの問いが、未決の一覧にありません（${of("missing").length} 件）。直しを入れた骨子は、依頼した人が前と後を見て答えるまで進められません。`),
    `次の手: 次の行を、1 字も変えずに、未決の一覧（${issuesLib.ISSUES_DOCUMENT_PATH}）の表の終わりに足す。表示を作り直して、依頼した人の回答の画面で答えをもらう。`, ...rows(of("missing"))].join("\n")) };
  if (of("changed").length) return { amended, error: new Error([head(`骨子の直しの問いの文が、展開が書いた物と違います（${of("changed").map((entry) => entry.id).join("、")}）。題と困ること（前と後の文）は、合意した骨子と今の骨子の違いから道具が作ります。`),
    "次の手: 未決の一覧のその行を、次の行に 1 字も変えずに戻す。表示を作り直して、依頼した人の回答の画面で答えをもらう。", ...rows(of("changed"))].join("\n")) };
  const open = [...of("unanswered"), ...of("answerer")];
  if (open.length) return { amended, error: new Error([head(`骨子の直しの問いに、依頼した人の回答の画面の決まった答えがありません（${open.map((entry) => entry.id).join("、")}）。`),
    ...(of("answerer").length ? [`- 答える人が依頼した人でない行があります（${of("answerer").map((entry) => entry.id).join("、")}）。答える人の列を「${issuesLib.INTAKE_ANSWERER}」に戻してください。`] : []),
    "次の手: 依頼した人が、回答の画面で、前と後を見て「後のとおり」「前のまま」「書き直す」のどれかを答える。書き出しを取り込んでから、承認をやり直す。"].join("\n")) };
  return { error: null, amended };
}

function briefAmendPlan(manifest, agreement) {
  const amendments = (Array.isArray(agreement.receipt?.amendments) ? agreement.receipt.amendments : []).filter((entry) => entry && typeof entry.id === "string");
  if (!amendments.length) return null;
  const stop = (reason, next) => new Error([`intake expand を実行できません: ${reason}。要件の文書は作っていません。`, `次の手: ${next}`].join("\n"));
  const reshow = `${briefStepText(BRIEF_STEPS.page, manifest)}。${briefStepText(BRIEF_STEPS.reply, manifest)}。`;
  const current = briefOutlineState(manifest).outline;
  // 整理した骨子がまだ直されていない時（版が合意の時のまま）は、合意した骨子 = 今の骨子（違いは 0）。
  const agreed = agreement.amended ? normalizeOutline(manifest.brief?.agreed?.outline).outline : current;
  if (!current || !agreed) throw stop("整理した骨子（今の物か、合意した時の写し）を読めません", reshow);
  const { differences, concernsChanged, askChanged } = outlineDifferences(agreed, current);
  if (askChanged) throw stop("誰に確かめるか（出た名前と、仮の割り当て）が、合意した骨子と違います（一言の直しで変えてよいのは、整理した文だけです。名前か割り当てを変える時は、もう一度骨子の 1 枚を見せます）", reshow);
  if (concernsChanged) throw stop("気になった点（人が選んで答えた問い）が、合意した骨子と違います（一言の直しで変えてよいのは、整理した文だけです。問いか選択肢を変える時は、もう一度骨子の 1 枚を見せます）", reshow);
  const name = (entry) => `${cleanInline(String(entry.name ?? entry.id))}（人の直し「${cleanInline(String(entry.note ?? ""))}」）`;
  // 直しと欄の結び方: 整理した骨子の amended に、AI がその直しで変えた欄を書いていれば、その欄。書いていなければ、項目ごとの決まった欄。
  // 結ぶのは、実際に違いのある欄だけ（書いただけで違いの無い欄は、違いにも、人の直しを入れた所にもならない）。
  const told = new Map();
  for (const entry of current.amended ?? []) told.set(entry.item, [...(told.get(entry.item) ?? []), ...entry.fields]);
  const fieldsOf = (id) => told.get(id) ?? outlineFieldsOfItem(id);
  const missing = amendments.filter((entry) => !differences.some((difference) => fieldsOf(entry.id).includes(difference.field)));
  if (missing.length) {
    throw stop(`直しの入れ忘れ: ${missing.map(name).join("、")}に当たる違いが、整理した骨子にありません`,
      `人の直しの文を、整理した骨子に入れて（JSON のファイルを直して intake brief outline --id ${manifest.id} --file <そのパス>。直す所がその項目の欄でない時は、整理した骨子の amended に { "item": 項目の ID, "fields": [ 変えた欄 ] } を書く）、intake expand --id ${manifest.id} を打ち直す（空白だけの書き換えは、違いに数えません。直しが要らなかった時は、人に骨子の 1 枚で直しの欄を空にして答え直してもらう）。`);
  }
  if (differences.length > OUTLINE_AMEND_LIMIT) {
    throw stop(`合意した骨子との違いが ${differences.length} つあります（${OUTLINE_AMEND_LIMIT} つまで）: ${differences.map((entry) => entry.label).join("、")}。一言の直しの範囲を超えているので、直した骨子をもう一度人に見せます`, reshow);
  }
  return { agreedVersion: agreement.agreedVersion, differences: differences.map((entry) => ({ ...entry, asked: amendments.filter((item) => fieldsOf(item.id).includes(entry.field)).map((item) => ({ id: item.id, note: cleanInline(String(item.note ?? "")) })) })) };
}

/**
 * 骨子の合意の後に、要件の正本の組（と実行計画）を作る（intake expand）。今の台帳への有効な骨子の合意が無い・古い時は、何も作らずに断る。
 * - 作る物は、内部の createIntake（段 2・3）が作る物と同じ（2 件目からの依頼は新しいまとまりの文書を足す）。
 * - 目的と範囲の文書の「背景と目的」「範囲」「利用者と関係者」と最初の要求の文書の説明に、合意した骨子の文を入れる（目的と範囲の文書を新しく作る時だけ。既にある正本は上書きしない）。
 * - 依頼の台帳の目的と範囲の問い（Q-01・Q-02）は、骨子の合意で閉じ、未決の行を立てない。骨子の項目が人の言葉（chat の照合済みで、答えが人の発言の
 *   字面にある）の時は、その照合の記録（経路 chat）で閉じる。そうでない時（資料の出どころ・AI が見せた案への了承）は、人が骨子の 1 枚でその項目に
 *   ○ を付けた合意の受領証を経路（brief）にして閉じ、受領証の場所と固定した版を残す。承認（intake approve）の時に、受領証と版を照らす。
 * - 骨子で「分からない」とした項目は 30-未決 の行（承認を止める）にする。
 */
export async function expandIntake(root, options) {
  assertNoSecrets(JSON.stringify(options));
  await resolveIntake(root, options.id);
  return withWaitingLock(join(root, "docs/product/intake/.create"),
    () => withLockedIntake(root, options.id, (record) => expandIntakeLocked(root, record)), { label: '依頼の作成' });
}

async function expandIntakeLocked(root, { path, manifest }) {
  assertBriefLedger(manifest, "intake expand");
  if (briefExpanded(manifest)) throw new Error(`この依頼は展開済みです（${manifest.brief.expandedAt}）。要件の正本の組は ${manifest.artifacts?.requirementPath ?? "docs/product/requirements/"} にあります。`);
  if (manifest.tier !== 2 && manifest.tier !== 3) throw new Error("intake expand は段 2・3 の依頼だけで使います（依頼の記録の tier を確かめてください）。");
  const status = briefStatus(manifest);
  const agreement = await readBriefAgreement(root, manifest);
  if (agreement.state !== "valid") {
    const reason = agreement.state === "none" ? "骨子の合意がありません"
      : agreement.state === "stale" ? "骨子の合意の後に骨子の台帳が変わっています（合意が古い）"
      : agreement.state === "revoked" ? BRIEF_REVOKED_REASON
      : `骨子の合意の受領証（${agreement.path}）を読めないか、この依頼の骨子の合意の形ではありません`;
    throw new Error([`intake expand を実行できません: ${reason}。要件の文書は作っていません。`, `次の手: ${briefNextStep(manifest, status, agreement)}`].join("\n"));
  }
  if (status.missingRequired.length) throw new Error(`intake expand を実行できません: 骨子の必須の項目に出どころがありません。次の手: ${briefNextStep(manifest, status, agreement)}`);
  const name = manifest.briefStage?.name;
  if (typeof name !== "string" || !name) throw new Error("依頼の記録に骨子の段の名前（briefStage.name）がありません。依頼の記録を git で戻してください。");
  const first = (id) => briefRows(manifest, id)[0];
  const now = timestamp();
  // 合意した整理（整理した骨子のある合意だけ）。文は台帳の整理した骨子（合意の版で照らし済み）、仮定と気になった点の答えは受領証の項目ごとの答え。
  // 直しのある合意: 合意した骨子と直した骨子の違いを確かめる（入れ忘れ・上限・気になった点の変更は、ここで断る）。違い 1 つずつを、依頼した人が答える、
  // 承認を止める未決にする（文に前と後。回答の画面で決まった答えが付くまで、承認は止まる）。未決の一覧の先に置く。
  const amend = briefAmendPlan(manifest, agreement);
  const sheet = agreedBriefSheet(manifest, status, agreement);
  // 題は「どこに、どの直しを入れたか。これでよいか」だけにする。前・後・足した物・消した物は「困ること」の列に、決まった印（【前】【後】【足した物】【消した物】）で
  // 分けて渡す（回答の画面が、印で分けて別の行に並べる）。違いの中身の正は、依頼の記録の brief.amended（承認の守りが照らす）。
  const amendUnknowns = briefAmendUnknowns(amend?.differences ?? []);
  const brief = { version: agreement.version, agreedDate: String(agreement.decidedAt ?? now).slice(0, 10), purpose: first("B-01"), users: first("B-02"), scope: first("B-03"),
    rows: (id) => briefRows(manifest, id), sheet, unit: cleanInline(manifest.title), unknowns: [...amendUnknowns, ...(sheet ? [...sheet.ledgerUnknowns, ...sheet.unknowns] : status.unknowns)],
    // 印（aspect）の付いた気になった点に、人が骨子の 1 枚で選んだ答え。展開が要件の文書のその観点の行に入れ、同じ問いの未決を立てない。
    aspectAnswers: sheet ? sheet.chosen.filter((entry) => entry.aspect).map((entry) => ({ aspect: entry.aspect, value: briefChoiceValue(entry.label, entry.note), question: entry.question, concern: entry.id })) : [],
    agreement: { version: agreement.version, date: String(agreement.decidedAt ?? now).slice(0, 10), receipt: agreement.path } };
  // 目的・範囲の問い（Q-01・Q-02）を骨子の合意で閉じる（人が答えた経路）。未決の行は立てない。
  // - 骨子の項目が人の言葉（答えが人の発言の字面にある chat の行）の時は、その照合の記録を写して経路 chat で閉じる
  //   （承認の時に、今までどおり会話の記録で照らし直される）。
  // - そうでない時（資料の出どころ・AI が見せた案への了承）は、人が骨子の 1 枚でその項目に ○ を付けた合意の受領証を経路にして閉じる
  //   （経路 brief。受領証の場所と固定した版を残し、承認の時に受領証と版を照らす）。受領証でその項目が ok でなければ、展開しない。
  const closedQuestions = [], closedVia = {};
  for (const [itemId, questionId] of BRIEF_QUESTION_LINKS) {
    const row = first(itemId);
    const question = manifest.questions.find((item) => item.id === questionId);
    if (!question || question.status === "answered") continue;
    const closedBy = { gate: BRIEF_GATE, item: itemId, briefVersion: agreement.version, receipt: agreement.path };
    const spoken = rowProvenance(row) === "human" && row.answerSource === "human";
    if (!spoken && !briefItemAgreed(agreement.receipt, itemId)) {
      throw new Error([`intake expand を実行できません: 骨子の合意の受領証（${agreement.path}）の項目の確かめで、${briefItemName(itemId)}が ok ではありません。要件の文書は作っていません。`,
        `次の手: ${briefStepText(BRIEF_STEPS.page, manifest)}。`].join("\n"));
    }
    for (const field of ROUTE_FIELDS) delete question[field];
    if (spoken) {
      Object.assign(question, { status: "answered", answer: row.answer, answeredBy: row.recordedBy ?? DEFAULT_HUMAN_LABEL, answeredAt: now, answeredVia: "chat", closedBy });
      for (const field of BRIEF_ROUTE_FIELDS) if (row[field] !== undefined) question[field] = row[field];
    } else {
      Object.assign(question, { status: "answered", answer: row.answer, answeredBy: cleanInline(String(agreement.receipt.actor ?? "")) || DEFAULT_HUMAN_LABEL, answeredAt: now,
        answeredVia: BRIEF_ANSWER_VIA, closedBy });
    }
    closedQuestions.push(questionId);
    closedVia[questionId] = question.answeredVia;
  }
  // 「何ができれば使えると言えるか」の問いは、成功の姿が人の言葉で決まっている時、骨子の合意で閉じる（同じ事を、展開の後にもう一度聞かない）。
  // - 骨子の台帳の成功の姿の行（分からない でない物）: 人の言葉の行は経路 chat、そうでない行は、人が骨子の 1 枚でその項目に ○ を付けた時だけ経路 brief。
  // - 骨子の 1 枚の成功の姿の欄に人が書いた文（受領証に残る）: 経路 brief。承認の時に、受領証のその文と照らす。
  const successQuestion = manifest.questions.find((item) => item.id === BRIEF_SUCCESS_QUESTION);
  if (successQuestion && successQuestion.status !== "answered") {
    const row = first(BRIEF_SUCCESS_ITEM.id);
    const known = Boolean(row) && Boolean(cleanInline(String(row.answer ?? ""))) && !status.unknowns.some((entry) => entry.item === BRIEF_SUCCESS_ITEM.id);
    const spoken = known && rowProvenance(row) === "human" && row.answerSource === "human";
    const closedBy = { gate: BRIEF_GATE, item: BRIEF_SUCCESS_ITEM.id, briefVersion: agreement.version, receipt: agreement.path };
    const actor = cleanInline(String(agreement.receipt.actor ?? "")) || DEFAULT_HUMAN_LABEL;
    let closed = true;
    if (spoken) {
      for (const field of ROUTE_FIELDS) delete successQuestion[field];
      Object.assign(successQuestion, { status: "answered", answer: row.answer, answeredBy: row.recordedBy ?? DEFAULT_HUMAN_LABEL, answeredAt: now, answeredVia: "chat", closedBy });
      for (const field of BRIEF_ROUTE_FIELDS) if (row[field] !== undefined) successQuestion[field] = row[field];
    } else if (known && briefItemAgreed(agreement.receipt, BRIEF_SUCCESS_ITEM.id)) {
      for (const field of ROUTE_FIELDS) delete successQuestion[field];
      Object.assign(successQuestion, { status: "answered", answer: row.answer, answeredBy: actor, answeredAt: now, answeredVia: BRIEF_ANSWER_VIA, closedBy });
    } else if (sheet?.success) {
      for (const field of ROUTE_FIELDS) delete successQuestion[field];
      Object.assign(successQuestion, { status: "answered", answer: sheet.success, answeredBy: actor, answeredAt: now, answeredVia: BRIEF_ANSWER_VIA, closedBy: { ...closedBy, written: true } });
    } else closed = false;
    if (closed) { closedQuestions.push(BRIEF_SUCCESS_QUESTION); closedVia[BRIEF_SUCCESS_QUESTION] = successQuestion.answeredVia; }
    else {
      // 成功の姿がまだ決まっていない時: 骨子の未決（台帳の行か、整理した骨子の言い直し）が同じ事を聞くので、問いの未決を別に立てず、
      // その 1 件に問いを結ぶ（答えが付いたら、問いも閉じる）。題は、読んで答えられる文にする。
      const same = brief.unknowns.find((entry) => entry.item === BRIEF_SUCCESS_ITEM.id && !entry.key && !entry.amend);
      if (same) Object.assign(same, { question: BRIEF_SUCCESS_QUESTION, title: `どうなったら『使える』と言えますか（例: 月末の締めまでに、訂正が全部済んでいる。骨子では、まだ決まっていない${same.ask ? `。聞く相手: ${same.ask}` : ""}）`, trouble: "決まらないと、できあがった物が使えるかどうかを確かめられない" });
    }
  }
  if (sheet) {
    // 使う人の事は、骨子の 1 枚の「使われ方」で人が確かめている。展開の後に聞くのは、残り（端末・必要な画面の状態）だけにする。
    const users = manifest.questions.find((item) => item.id === BRIEF_USERS_QUESTION.id);
    if (users && users.status !== "answered") users.question = BRIEF_USERS_QUESTION.rest;
    // このアプリで登録や変更をするかは、整理した骨子に writes がある時、骨子の 1 枚の範囲で人が確かめている。問いを骨子の合意で閉じる（経路 brief）。
    // 登録・変更がある時の細かい決まりは、細かい業務の決まりを確かめる人への未決にする。
    const writes = manifest.questions.find((item) => item.id === BRIEF_WRITES_QUESTION);
    if (sheet.writes && writes && writes.status !== "answered" && briefItemAgreed(agreement.receipt, "B-03")) {
      for (const field of ROUTE_FIELDS) delete writes[field];
      Object.assign(writes, { status: "answered", answer: briefWritesAnswer(sheet.writes), answeredBy: cleanInline(String(agreement.receipt.actor ?? "")) || DEFAULT_HUMAN_LABEL, answeredAt: now,
        answeredVia: BRIEF_ANSWER_VIA, closedBy: { gate: BRIEF_GATE, item: "B-03", briefVersion: agreement.version, receipt: agreement.path } });
      closedQuestions.push(BRIEF_WRITES_QUESTION);
      closedVia[BRIEF_WRITES_QUESTION] = BRIEF_ANSWER_VIA;
    }
    if (sheet.writes?.length) brief.unknowns.push({ title: `${sheet.writes.map(text => `「${text}」`).join("")}の決まりを教えてください。① 誰ができますか ② いつまで直せますか ③ 取り消す時はどうしますか（例: ① 担当した本人 ② 承認されるまで ③ 本人が取り下げ、記録は残す）`, trouble: "決まらないと、登録・変更の画面と権限を作れない", askTopic: "W-01" });
    brief.usersClosed = true;
  }
  const sessionPath = manifest.artifacts.sessionPath;
  const { layout, paths, issueNotes } = await writeIntakeDocuments(root, manifest, { name, legacyNames: Array.isArray(manifest.briefStage.legacyNames) ? manifest.briefStage.legacyNames : [],
    format: 3, sessionPath, newSession: false, brief });
  // 作業記録に要件と実行計画を結ぶ（骨子の段の間は unassigned）。
  const sessionFile = pathInside(root, sessionPath);
  let session = await readFile(sessionFile, "utf8");
  for (const [key, value] of Object.entries({ requirement: paths.requirementPath, plan: paths.planPath })) session = replaceFrontmatterField(session, key, value);
  // 骨子の段の間の行（作成の時に道具が書いた文のまま残っている時だけ）を、展開の後の行に置き換える。
  for (const [from, to] of [[sessionStateLine(manifest, true), `- 骨子の合意（${brief.agreedDate}）の後に、要件の正本の組を作った（intake expand）。要件・計画はたたき台で、作るものはまだ承認されていない。`],
    [sessionNextLines(manifest, true), "- 残りの雛形の行を埋め、回答の画面を人に渡して止まる。確認事項を解決し、要件を具体化して承認を求める。"], [sessionBlockerLine(true), sessionBlockerLine(false)]]) session = session.replace(from, () => to);
  await atomicWrite(sessionFile, session);
  manifest.updatedAt = timestamp();
  manifest.brief.expandedAt = manifest.updatedAt;
  manifest.brief.expandedVersion = agreement.version;
  // 道具が「全体に関わること」の文書を最初に作った展開の印。印のある組では、点検と承認が、重い観点の行の出どころを、骨子の合意か
  // 回答の画面の本人の答え・○ と照らす（出どころの列の字では通さない）。前からある文書（2 件目からの依頼・前の版で作った物）には付けない。
  // 印は 2 か所に書く（依頼の記録と、取り込みの記録の expandedBy）。片方だけの時は、点検が失敗にし、承認も止まる。
  if (manifest.createdDocuments.includes((await import("./intake-issues.mjs")).OVERALL_PATH)) {
    manifest.heavyProvenance = true;
    await (await import("./requirements-views.mjs")).writeExpandMark(pathInside(root, BRIEF_ASPECT_RECORD_PATH), manifest.id);
  }
  // 直しのある合意の後の違いの記録（合意した版・違いの欄と前後の文・立てた未決の ID。未決は一覧の先頭から違いの数だけ）。
  if (amend) manifest.brief.amended = { agreedVersion: amend.agreedVersion, version: agreement.version,
    diffs: amend.differences.map((entry) => ({ field: entry.field, label: entry.label, before: entry.before, after: entry.after, added: entry.added, removed: entry.removed, asked: entry.asked.map((item) => item.id) })),
    issues: (manifest.briefIssues ?? []).slice(0, amend.differences.length) };
  const rule = questionRules(manifest);
  manifest.status = manifest.questions.some((item) => rule(item).material && item.status !== "answered") ? "needs-answers" : "ready-for-approval";
  await updateArtifacts(root, manifest, false);
  await writeJson(path, manifest);
  const notes = [...layoutNotes(layout), ...issueNotes];
  const askToAdd = brief.productWritten ? [] : [...(sheet?.askTo ?? []).filter((entry) => entry.kind === "named" || entry.kind === "other").reduce((map, entry) => {
    const detail = OUTLINE_ASK_TOPICS.find((topic) => topic.id === entry.id)?.detail;
    return map.set(entry.who, [...(map.get(entry.who) ?? []), `${entry.topic}${detail ? `（${detail}）` : ""}`]);
  }, new Map())].map(([name, asks]) => ({ name, asks }));
  // 骨子で決まった聞く相手（気になった点の補足で名指しした人・まだ決まっていないことの聞く相手）も、表に無ければ足してもらう。
  if (!brief.productWritten) for (const name of sheet?.agreedAnswerers ?? []) if (!askToAdd.some((entry) => entry.name === name)) askToAdd.push({ name, asks: ["骨子でまだ決まっていない事のうち、聞く相手がこの人の物"] });
  // 出どころの分からない組の印がある依頼で、前からある 目的と範囲の文書を上書きしなかった時: 3 節は骨子の文になっていないので、次の手の先頭に出す（自動では書き換えない）。
  const productPath = await productDocumentPath(root);
  const productKept = manifest.briefStage?.existing?.unowned === true && !manifest.createdDocuments.includes(productPath) && await existsIgnoringCase(root, productPath);
  console.log(expandOutputText({ id: manifest.id, stage: "expanded", intake: `docs/product/intake/${manifest.id}/intake.json`, session: sessionPath, ...manifest.artifacts,
    created: manifest.createdDocuments, closedQuestions, closedVia, briefIssues: manifest.briefIssues ?? [],
    // 骨子の 1 枚で人が選んだ答えで埋めた観点の行（同じ問いは、展開の後の未決に立てていない）。
    ...(manifest.briefAspects?.length ? { briefAspects: manifest.briefAspects.map((entry) => ({ id: entry.id, aspect: entry.aspect, value: entry.value })) } : {}),
    ...(sheet ? { fromBrief: { text: `合意した整理の文（ひとこと・目的・使われ方・やること・やらないこと・項目ごとの受け取り）を ${productPath} と最初の要求の文書の説明に入れた`, confirmedAssumptions: sheet.assumptions.length, chosen: sheet.chosen.length, unknowns: sheet.unknowns.length } } : {}),
    // 直しのある合意の後の違い（欄・頼まれた直しに当たるか・立てた未決）。違いは、依頼した人が回答の画面で答えるまで承認を止める。
    ...(amend ? { briefAmendments: amend.differences.map((entry, index) => ({ field: entry.field, label: entry.label, asked: entry.asked.length > 0, issue: manifest.brief.amended.issues[index] ?? null })),
      briefAmendmentsNote: "合意した骨子と直した骨子の違いを、1 つずつ、依頼した人が答える未決にした（頼まれずに変えた所も）。回答の画面で「後のとおり」「前のまま」「書き直す」の答えが付くまで、承認は止まる。AI が答えを書かない。" } : {}),
    // 目的と範囲の文書が前からある時（2 件目からの依頼）: 骨子の 1 枚で選ばれた答える人を、道具は表に足していない。足す人と確かめる事を出す。
    ...(askToAdd.length ? { askToAdd, askToAddNote: `骨子の 1 枚で、依頼した人が上の人に確かめると選びました。目的と範囲の文書は前からあるので、道具は答える人の表を書き換えていません。次にする事: ${productPath} の「答える人」の表に、上の人の行を足し（答える範囲に確かめる事を書き、同じ事を依頼した人の行から外す。細かい業務の決まりの人には「主に読むまとまり」にこの依頼のまとまりを書く）、その事に当たる観点の行と未決の「答える人」をその人にして、変更の記録に書く。` } : {}),
    ...(notes.length ? { notes } : {}),
    // 埋め方（行は 1 つのファイルで requirements fill に渡す）と、そのまま使える入力の見本（この案件の文書の名前つき）。
    fillWith: INTAKE_FILL_WITH, fillExample: intakeFillExample({ intakeId: manifest.id, documents: [productPath, manifest.artifacts?.requirementPath ?? ""], unitTitle: manifest.title, shared: manifest.createdDocuments.includes(productPath) ? "new" : "existing" }),
    next: productKept ? `${PRODUCT_KEPT_STEP} → ${intakeNextStep(manifest.tier)}` : intakeNextStep(manifest.tier),
    // 埋める所・この段で読まない物・番号の採り方（出力の最後。next の近く）。
    ...intakeFillGuide(productPath) }));
  return manifest;
}
