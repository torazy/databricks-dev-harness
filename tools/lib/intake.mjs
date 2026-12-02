import { copyFile, mkdir, readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, extname, join, posix } from "node:path";
import { resolveWorkloads } from "./workloads.mjs";
import { acceptanceIds } from "./acceptance.mjs";
import { productDocuments, productDocumentLayout, allocateIds, needsInterfaces } from "./product-documents.mjs";
import { localizeNewSession } from "./session-state.mjs";
import { approvedVerdictContract } from "./verdict.mjs";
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
  const business = new Set(['Q-01','Q-02','Q-03','Q-04','Q-05','Q-07','Q-11','Q-20','Q-21','Q-31']);
  return questions.map(([id, question, material, category]) => ({ id, question, material, category,
    resolutionOwner: business.has(id) ? 'human-decision' : 'agent-investigation',
    status: "open", answer: null }));
}

// A material item must be resolved, but it is not automatically a question for a human.
// Old manifests remain conservative: agent triages their mixed technical/business wording first.
export function intakeWork(manifest) {
  const open=manifest.questions.filter(q=>q.material && q.status!=='answered');
  return {
    agentInvestigations:open.filter(q=>q.resolutionOwner!=='human-decision'),
    humanDecisionTopics:open.filter(q=>q.resolutionOwner==='human-decision'),
    instruction:'agentが資料・既存の回答・許可された読取で先に解決する。humanDecisionTopicsも未回答と断定せず原要求を照合する。残る業務/権限/費用の判断だけ、推奨案と影響を日本語で質問する。CLI・hash・JSON記入を人へ要求しない。',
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
architecture: ${manifest.designPath}
updated: ${manifest.updatedAt}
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
architecture: ${architecturePath}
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
const designPath = manifest => manifest.designPath ?? manifest.artifacts.architecturePath;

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
  // 番号の割り当てと文書の作成を製品単位で直列にする。同時の依頼は短く待ち、重ならない。
  return withWaitingLock(join(root, "docs/product/intake/.create"),
    () => createIntakeLocked(root, options, { title, summary, name, legacyNames }), { label: '依頼の作成' });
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

async function createIntakeLocked(root, options, { title, summary, name, legacyNames }) {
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

  // 製品に1つの文書（全体設計・データ設計・環境設計・運用手順）は、既にあれば使い、変更しない。
  const layout = await productDocumentLayout(root, name, { ui: capabilities.ui, interfaces: needsInterfaces(workloadSelection.selectedIds) });
  const paths = layout.artifacts;
  const sessionPath = `work/sessions/${sessionId}.md`;
  const legacyPaths = legacyNames.flatMap(alias => ['docs/product/requirements', 'docs/product/architecture', 'work/plans'].map(dir => `${dir}/${alias}.md`));
  const createdPaths = layout.created.map(key => paths[`${key}Path`]);
  for (const candidate of [...createdPaths, paths.planPath, sessionPath, ...legacyPaths]) {
    if (await existsIgnoringCase(root, candidate)) throw new Error(`同じ名前の文書が既にあるため、上書きせずに止めました: ${candidate}。続きの依頼なら既存の作業記録から再開し、別の機能なら --name で別の名前を指定してください。`);
  }
  // この機能の作業記録・承認・taskは、機能ごとの機能設計を設計の参照にする（全体設計の変更がほかの機能の承認を古くしない）。
  manifest.designPath = paths.functionsPath;
  const created = new Set(layout.created);
  const ids = await allocateIds(root, {
    REQ: 1, AC: 2, FN: 1, TC: 1, PLAN: 1, UI: paths.uiPath ? 1 : 0, IF: paths.interfacesPath ? 1 : 0,
    ARC: created.has('architecture') ? 1 : 0, DATA: created.has('data') ? 1 : 0, ENV: created.has('environments') ? 1 : 0, OPS: created.has('runbooks') ? 1 : 0,
  });
  manifest.documentIds = Object.fromEntries(Object.entries(ids).filter(([, values]) => values.length));
  manifest.artifacts = { ...paths, sessionPath };
  manifest.documentRoles = layout.roles;
  manifest.createdDocuments = createdPaths;
  if (Object.keys(layout.candidates).length) manifest.sharedCandidates = layout.candidates;
  manifest.sources = await collectSources(root, id, optionList(options.source));
  const documents = await productDocuments(manifest, layout, { name, product: await productName(root, title), ids });
  acceptanceIds(documents.requirement);
  for (const [key, content] of Object.entries(documents)) await atomicWrite(join(root, paths[`${key}Path`]), content);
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
  console.log(JSON.stringify({ intake: `docs/product/intake/${id}/intake.json`, session: sessionPath, ...manifest.artifacts, design: manifest.designPath, created: createdPaths, ...(notes.length ? { notes } : {}) }, null, 2));
  return manifest;
}

export async function answerIntake(root, options) {
  assertNoSecrets(JSON.stringify(options));
  return withLockedIntake(root, options.id, (record) => answerIntakeLocked(root, options, record));
}

async function answerIntakeLocked(root, options, { path, manifest }) {
  const questionId = cleanInline(options.question).toUpperCase();
  const answer = cleanInline(options.answer);
  const actor = cleanInline(options.actor);
  if (!questionId || !answer || !actor) throw new Error("intake answer requires --question, --answer, and --actor.");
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
  manifest.updatedAt = timestamp();
  manifest.status = manifest.questions.some((item) => item.material && item.status !== "answered")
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
  console.log(JSON.stringify({ id: manifest.id, status: manifest.status, answered: questionId }, null, 2));
  return manifest;
}

export async function approveIntake(root, options) {
  assertNoSecrets(JSON.stringify(options));
  return withLockedIntake(root, options.id, (record) => approveIntakeLocked(root, options, record));
}

async function approveIntakeLocked(root, options, { path, manifest }) {
  const actor = cleanInline(options.actor);
  const evidence = cleanInline(options.evidence);
  if (!actor || !evidence) throw new Error("intake approve requires --actor and --evidence.");
  const open = manifest.questions.filter((item) => item.material && item.status !== "answered");
  if (open.length) throw new Error(`Cannot approve while material questions are open: ${open.map((item) => item.id).join(", ")}`);
  // 台帳は道具が依頼記録から描き直す部分なので、描き直した台帳で検査する。本文は書かれたとおりに検査する。
  acceptanceIds(withAnswerLedger(await readFile(pathInside(root, manifest.artifacts.requirementPath), "utf8"), manifest.questions));
  // 審判（verdict-contract）が承認済みなら、session の gate を保ち、審判が凍結した要件・ベンチマークを変える approve は拒否する。
  const verdictReceipt = await approvedVerdictContract(root, manifest.sessionId);
  manifest.status = "accepted";
  manifest.updatedAt = timestamp();
  manifest.approval = { actor, evidence, decidedAt: manifest.updatedAt };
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
  for (const relativePath of [manifest.artifacts.requirementPath, designPath(manifest), manifest.artifacts.benchmarkPath].filter(Boolean)) {
    artifactHashes[relativePath] = sha256(await readFile(pathInside(root, relativePath)));
  }
  manifest.approval.artifactHashes = artifactHashes;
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
  });
  await writeJson(path, manifest);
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
    if (approved && relativePath === manifest.artifacts.requirementPath) acceptanceIds(content);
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
