// 形 3 の要件の、まとまりごとの承認（止める物の確かめと、共有の正本の取り出しの固定と、承認の後の要確認）。ファイルを読む薄い層。
// 止める物の数え方は requirements-checks.mjs の approvalBlockers（純粋な関数）にある。ここは正本の組と取り込みの記録を読んで渡す。
//
// - requirementApprovalStatus: 案件の根とまとまりの文書のパスから、承認を止める物を返す。回答の記録の画面からの取り込みの節が
//   取り込みの記録と合わない（answer-import-changed・answer-import-unrecorded・answer-import-missing）時も止める。
//   表示/ の一致など、点検の全件は求めない（点検は harness check と requirements check の仕事）。
// - requirementScopeDigest: まとまりの ID から関係をたどった共有の正本の行（extractRequirementScope。回答の記録と変更は除く）を
//   決まった形の JSON にして sha256 を取る。まとまりの文書のファイル全体は受領証の artifactHashes に入るので、ここには入れない。
//   共有の正本のファイル全体は固定しない（ほかのまとまりの行を直しても、この承認は古くならない）。
// - unitRowsDigest: まとまりの文書の中の行（表の行と受入条件）の ID ごとの指紋。承認の受領証の requirementScopes の unitRows に書き、
//   承認の後にまとまりの文書の要求・決まり・受入条件を直した時も、変わった ID・下流・変更の記録の照合を出せるようにする。
// - approvalScopeStatus: product-intent の受領証の requirementScopes を今の正本から作り直して比べ、要確認かを返す。
//   変わった ID の下流（scopeChangeReview の needsReview）と、変更の記録に書かれていない変わった ID（unrecorded）も返す。
//   unitRows の無い受領証（まとまりの文書の行を固定する前の物）は、共有の正本の行だけで比べる。
//   共有の正本の行は、固定した指紋から見た形で比べる: 22-データ の「機能とデータの対応」の行で、承認の後に増えた空欄の列を落とすと
//   固定した指紋と同じになる行だけを、変わっていないと見る（scopeDigestSeenFrom。指紋の作り方と受領証の形は変えない）。
// - productRowsDigest: 要求と番号で結ばれず取り出しに入らない、製品全体の行（非機能の観点と値・要求に結ばない全体の決まり・目標と測り方・
//   範囲の作る作らない・利用者・背景と目的の文）の鍵ごとの指紋。承認の受領証の requirementScopes の productRows（任意の欄）に書く。
//   承認の後に固定した行が変わった・消えた時は要確認、足されただけの時は止めずに点検の知らせ（approvalScopeFindings の notices）で言う。
//   重い観点（権限・費用など）の非機能の行の追加は、足しただけと見ずに変わった行に数える（打ち消す行を足すだけの書き換えを止める）。
//   行が変わった・消えた表に足された行（shown）は、確かめの頁に出し、確かめの受領証で固定する（消して別の名前で足す書き換えを逃さない）。
//   空の productRows なのに今の正本に固定する行がある受領証も、形の違う欄と同じに要確認にする。
//   productRows の無い受領証（この固定の前の物）は比べない。欄があるのに形が違う受領証は、確かめられない物として要確認にする。
// - requirementConfirmationScope: 承認した範囲の確かめの受領証に書く範囲（確かめの元から見た形）。
// - previousApprovalScopeStatus: 承認を取り直す時に、前の受領証（取り消された物も）の requirementScopes と今の正本を同じ比べ方で比べる
//   （intake approve が、変更の記録に無い変わった ID が残れば断る）。
// - approvalScopeErrors: 案件の work/approvals の承認ごとに approvalScopeStatus を呼び、要確認を requirements check の失敗
//   （approval-scope-changed）の形で返す。表示/ と 点検の結果.md には入れない。
// 承認の 1 枚（requirements-views.mjs）も、承認できるかと数を同じ approvalBlockers と IMPORT_INTEGRITY_CODES で数える。
//
// このモジュールは requirements-views.mjs（読み込みの時に HTML の雛形を読む）を静的に読む。hook から静的に読まれるモジュール
// （verdict.mjs）は、このモジュールを関数の中で import() する。
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { answerImportSections, APPROVAL_STOPPING_CHECK_CODES, approvalStopLine, checkRequirements, DEFER_YES_TRACE, deferredIssuesDue, IMPORT_INTEGRITY_CODES, SCOPE_GAP_STEPS, approvalBlockers, checkAnswerImports } from './requirements-checks.mjs';
import { PRODUCT_DOCUMENT_PATHS, REQUIREMENTS_SET_FILES } from './product-documents.mjs';
import { DATA_MATRIX_HEADING, compareCodePoints, compareIds, downstreamOf, parseRequirementSet, readRequirementSources } from './requirements-model.mjs';
import { APPROVAL_SCOPE_ERROR_CODE, compareApprovalSheet, extractRequirementScope, readAnswerImportRecordText, writeRequirementViews } from './requirements-views.mjs';
import { VIEW_DIRECTORY_NAME } from './requirements-model.mjs';
import { cleanInline, exists, parseFrontmatter, pathInside } from './shared.mjs';
import { join } from 'node:path';
import { AI_FILL_STEP, SCREEN_TRANSITIONS_STEP } from './requirements-next-steps.mjs';
import { HEAVY_NON_FUNCTIONAL_ASPECTS } from './requirements-weight.mjs';

export const REQUIREMENT_SET_DIRECTORY = 'docs/product/requirements';
export const SCOPE_METHOD = 'requirements-scope/1';
// 承認を止める、取り込みの照合の失敗（正本は requirements-checks.mjs。承認の 1 枚も同じ物を数える）。
export { IMPORT_INTEGRITY_CODES };
// 取り出しに入れない共有の正本の部分（追記だけの回答の記録と、変更の記録）。
const EXCLUDED_PARTS = Object.freeze(['回答の記録', '変更']);
// まとまりの文書の置き場所: docs/product/requirements/ の直下の .md のうち、共有の正本（REQUIREMENTS_SET_FILES）でない物。
// 新しく作るまとまりは 10-<機能名>.md、既存の要件定義を形 3 へ移した物は元のパスのまま（例 受注.md）。
// 承認の受領証の schema（harness/schemas/approval.schema.json の requirementScopes の unit）も同じ形にそろえる。
const UNIT_DOCUMENT_PLACE = /^docs\/product\/requirements\/[^/]+\.md$/;
// 目的と範囲の文書は、新しい名前も前の名前も共有の正本（どちらの名前の案件でも、まとまりの文書として承認しない）。
const SHARED_DOCUMENTS = new Set([...REQUIREMENTS_SET_FILES, ...PRODUCT_DOCUMENT_PATHS]);
const ID_KEY = /^[A-Z]+-\d+$/;

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const normalizePath = path => String(path ?? '').replaceAll('\\', '/').replace(/^\.\//, '');

/** 案件の根からのパスが、形 3 のまとまりの文書の置き場所（docs/product/requirements/ の直下の .md で、共有の正本の名前でない物）か。 */
export const isUnitDocumentPath = path => { const normalized = normalizePath(path); return UNIT_DOCUMENT_PLACE.test(normalized) && !SHARED_DOCUMENTS.has(normalized); };

// 正本の組のフォルダーからの相対パス（docs/product/requirements/ を外す）。
function setRelative(unitPath) {
  const path = normalizePath(unitPath);
  const prefix = `${REQUIREMENT_SET_DIRECTORY}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function unitOf(model, unitPath) {
  const relative = setRelative(unitPath);
  const unit = model.units.find(entry => entry.path === relative);
  if (!unit) throw new Error(`まとまりの文書 ${REQUIREMENT_SET_DIRECTORY}/${relative} が、正本の組のまとまり（front matter の part: まとまり）に無い。`);
  return unit;
}

// 表示・点検と同じ口で読む（道具が最初に展開した組の印も同じに渡る）。
const readImportRecordText = dir => readAnswerImportRecordText(dir);

// 期限の関門。関門ごとの、過ぎた期限（未決の「決める時」）。
const DUE_WHENS = Object.freeze({ 'ui-mock': ['試作を見て'], 'production-deploy': ['試作を見て', '使い始める前'] });
const DUE_GATE_NAMES = Object.freeze({ 'ui-mock': '画面の承認', 'production-deploy': '使い始める前の確かめ（本番への反映）' });
/**
 * 関門（ui-mock・production-deploy）へ進む時に、期限を過ぎても開いたままの、後回しにした未決（deferredIssuesDue）。
 * 要件の正本の組が無い案件・読めない組・後回しの答えの無い組では空（関門を新しく止めない）。
 */
export async function deferredIssuesDueAt(root, gate) {
  return (await deferredGateState(root, gate)).due;
}
// 関門の様子。due は期限を過ぎた未決。blocked は、判断できない理由（後回しの答えの跡があるのに、組を読めない・その節が取り込みの記録と合わない）。
// 跡（回答の記録の文書に、取り込みが書く「決まらないまま作り始めてよい（いつまで: …」の文）が 1 つも無い案件では、読めない組でも新しく止めない。
async function deferredGateState(root, gate) {
  const none = { due: [], blocked: null };
  const whens = DUE_WHENS[gate];
  if (!whens) return none;
  const dir = pathInside(root, REQUIREMENT_SET_DIRECTORY);
  if (!await exists(dir)) return none;
  // 跡のある文書（正本の組の直下の md を、そのまま読む。組として読めない時にも探せるように、モデルを通さない）。
  const traced = [];
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
      const text = (await readFile(join(dir, entry.name), 'utf8')).replace(/\r\n/g, '\n');
      if (text.includes(DEFER_YES_TRACE)) traced.push({ path: entry.name, text });
    }
  } catch { return none; }
  if (!traced.length) {
    try {
      const sources = await readRequirementSources(dir);
      const model = parseRequirementSet(sources);
      return { due: deferredIssuesDue(model, checkAnswerImports({ files: sources, model, recordText: await readAnswerImportRecordText(dir) }).verified, whens), blocked: null };
    } catch { return none; }
  }
  let model, verified;
  try {
    const sources = await readRequirementSources(dir);
    model = parseRequirementSet(sources);
    ({ verified } = checkAnswerImports({ files: sources, model, recordText: await readAnswerImportRecordText(dir) }));
  } catch (error) {
    return { due: [], blocked: `後回しにした問いがあるのに、要件の組を読めないので、決まったかを確かめられません（${cleanInline(String(error?.message ?? error))}）。` };
  }
  // 跡のある取り込みの節が、照合の通った節に入っているか（文書が回答の記録として読まれていない時も、通っていないと数える）。
  const unverified = traced.flatMap(({ path, text }) => answerImportSections(text).filter(section => section.text.includes(DEFER_YES_TRACE)
    && !verified.some(entry => entry.document === path && entry.start === section.start)).map(section => `${path} の「${section.heading}」`));
  if (unverified.length) return { due: [], blocked: `後回しにした問いの答えのある取り込みの節が、取り込みの記録と合いません（書き換えられたか、記録が無い）: ${unverified.join('、')}。` };
  return { due: deferredIssuesDue(model, verified, whens), blocked: null };
}
/** 期限を過ぎた未決があれば断る（断りの文に、未決の ID・題・決める人・次の手）。 */
export async function assertDeferredIssuesDecided(root, gate) {
  const { due, blocked } = await deferredGateState(root, gate);
  if (blocked) throw new Error(`${DUE_GATE_NAMES[gate]}へ進めません。${blocked}\n次の手: requirements check --tier 2|3 で失敗を直してから、もう一度この関門へ進む。`);
  if (!due.length) return;
  const rowNote = { open: '', closed: '。未決の行が、画面の決まった答えの無いまま閉じてあります（AI が、状態を「未決」に戻す）', missing: '。未決の行がありません（AI が、未決の一覧にこの問いの行を戻す）' };
  throw new Error([`${DUE_GATE_NAMES[gate]}へ進めません。「決まらないまま作り始めてよい」と答えて後回しにした問いに、期限を過ぎても、画面の決まった答えがありません（${due.length} 件）。`,
    ...due.map(issue => `- ${issue.id}「${issue.title}」（いつまで: ${issue.when}。決める人: ${issue.decider ?? '—'}。後回しにした人: ${issue.person ?? '—'}）${rowNote[issue.row]}`),
    '次の手: AI が、その未決の決める時を「作る前」に直して（期限までは「次に聞くこと」に並ぶだけで、答える所が出ない）回答の画面を作り直し（requirements views --tier 2|3 --write）、その問いの答える人の回答の画面で、決める人の決めた事を決まった答えとして選んでもらい、書き出しを requirements import で取り込んで、未決を閉じる。正本の行だけを直しても、この関門は外れません。'].join('\n'));
}

async function readSet(root) {
  const dir = pathInside(root, REQUIREMENT_SET_DIRECTORY);
  if (!await exists(dir)) throw new Error(`要件の正本の組（${REQUIREMENT_SET_DIRECTORY}）がありません。`);
  const sources = await readRequirementSources(dir);
  return { dir, sources, model: parseRequirementSet(sources) };
}

/**
 * まとまり 1 つの承認を止める物。
 * @param {string} root  案件の根
 * @param {string} unitPath  まとまりの文書のパス（案件の根から。正本の組のフォルダーからでもよい）
 * @returns {Promise<{ unit: string, path: string, canApprove: boolean, stopping: object[], unreadable: object[], heavyWithoutScreen: object[],
 *   unmarkedHeavy: object[], lightUnconfirmed: string[], importErrors: object[], reasons: string[] }>}
 */
export async function requirementApprovalStatus(root, unitPath) {
  const { dir, sources, model } = await readSet(root);
  const unit = unitOf(model, unitPath);
  const imports = checkAnswerImports({ files: sources, model, recordText: await readImportRecordText(dir) });
  const importErrors = imports.errors.filter(error => IMPORT_INTEGRITY_CODES.includes(error.code));
  // 承認も止める点検の失敗（聞いてよいかを確かめていない答える人・題が書き換わった答え）。
  // 正本の組の点検の側の物（答えの反映の漏れ・AI の提案だけの合意）も同じ一覧で見る（段で変わらない失敗なので、段は 2 で読む）。
  const recordText = await readImportRecordText(dir);
  const checked = checkRequirements({ files: sources, model, tier: 2, answerImportRecord: recordText });
  const bindingErrors = [...imports.errors, ...checked.errors].filter(error => APPROVAL_STOPPING_CHECK_CODES.includes(error.code));
  const blockers = approvalBlockers({ model, verified: imports.verified, unit: unit.name });
  const list = rows => rows.map(row => row.id).join('、');
  // 骨子の直しに「前のまま」「書き直す」と答えた後に、文書がまだ直っていない所（依頼の承認が断る物を、ここで先に止める）。
  const briefAmendLeft = await (await import('./requirements-reflect.mjs')).briefAmendStops(root);
  const reasons = [
    blockers.stopping.length ? `承認を止める未決 ${blockers.stopping.length} 件（${list(blockers.stopping)}）` : null,
    blockers.unreadable.length ? `承認の列が読めない未決 ${blockers.unreadable.length} 件（${list(blockers.unreadable)}）` : null,
    blockers.heavyWithoutScreen.length ? `画面からの答えが無い重い問い ${blockers.heavyWithoutScreen.length} 件（${list(blockers.heavyWithoutScreen)}）` : null,
    blockers.unmarkedHeavy.length ? `印の無い重い前提 ${blockers.unmarkedHeavy.length} 件（${list(blockers.unmarkedHeavy)}）` : null,
    blockers.waitingMarks.length ? `名指しした人の印を待つ行 ${blockers.waitingMarks.length} 件（${list(blockers.waitingMarks)}）` : null,
    blockers.laterUnconfirmed.length ? `後で決めてよいかを確かめていない重い問い ${blockers.laterUnconfirmed.length} 件（${list(blockers.laterUnconfirmed)}）` : null,
    blockers.unlinkedWords.length ? `行き先の無い、人が書いた文 ${blockers.unlinkedWords.length} 件（回答の記録の行き先の表に、入れた行か入れない理由を書く。中身は requirements check に出る）` : null,
    importErrors.length ? `回答の記録の取り込みの照合の失敗 ${importErrors.length} 件（${[...new Set(importErrors.map(error => error.code))].join('、')}）` : null,
    ...bindingErrors.map(approvalStopLine),
    ...blockers.answeredValueMissing.map(row => `承認の前に直す事: ${row.detail}`),
    ...briefAmendLeft,
    blockers.templateRows.length ? `雛形の「未確定」のままの行・節 ${blockers.templateRows.length} 件` : null,
    blockers.uncoveredAspects.length ? `覆っていない非機能の観点 ${blockers.uncoveredAspects.length} 件（${list(blockers.uncoveredAspects)}）` : null,
    blockers.heavyAspectProvisional.length ? `仮の答えを置いた重い非機能の観点 ${blockers.heavyAspectProvisional.length} 件（${list(blockers.heavyAspectProvisional)}）` : null,
    blockers.answererMissing.length ? `答える人が決まっていない未決 ${blockers.answererMissing.length} 件（${list(blockers.answererMissing)}）` : null,
    blockers.screenTransitionsMissing.length ? `画面の移り変わりの表に行が無い（画面 ${blockers.screenTransitionsMissing.length} 件: ${list(blockers.screenTransitionsMissing)}）` : null,
    // 中身が 0 件（目標・要求・受入条件）と、機能とデータの対応の列の誤り。足りない物を 1 件ずつ文で出す。
    ...blockers.emptyScope.map(gap => gap.detail),
  ].filter(Boolean);
  // 理由ごとの次の手（同じ手は 1 回だけ）。
  const nextSteps = [...new Set([
    blockers.templateRows.length || blockers.uncoveredAspects.length || blockers.heavyAspectProvisional.length || blockers.answererMissing.length ? NEXT_STEPS.template : null,
    blockers.stopping.length || blockers.heavyWithoutScreen.length || blockers.unmarkedHeavy.length || blockers.waitingMarks.length ? NEXT_STEPS.screen : null,
    blockers.laterUnconfirmed.length ? NEXT_STEPS.deferral : null,
    blockers.unreadable.length ? NEXT_STEPS.unreadable : null,
    blockers.screenTransitionsMissing.length ? NEXT_STEPS.screenTransitions : null,
    importErrors.length ? NEXT_STEPS.importIntegrity : null,
    ...blockers.emptyScope.map(gap => SCOPE_GAP_STEPS[gap.code]),
  ].filter(Boolean))];
  return {
    ...blockers, path: `${REQUIREMENT_SET_DIRECTORY}/${unit.path}`, importErrors, reasons, nextSteps,
    bindingErrors,
    briefAmendLeft,
    canApprove: blockers.canApprove && !importErrors.length && !bindingErrors.length && !briefAmendLeft.length,
  };
}

/**
 * 承認済みのまとまりの文書（正本の組からの相対パス）。読めない依頼の記録は、承認済みと数えない（書けるかどうかは、承認の範囲の点検が止める）。
 * @returns {Promise<Set<string>>}
 */
export async function approvedUnitPaths(root) {
  const found = new Set(), dir = pathInside(root, 'docs/product/intake');
  if (!await exists(dir)) return found;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    try {
      const intake = JSON.parse(await readFile(pathInside(root, `docs/product/intake/${entry.name}/intake.json`), 'utf8'));
      if (intake.approval || intake.status === 'accepted') found.add(String(intake.artifacts?.requirementPath ?? '').replace(`${REQUIREMENT_SET_DIRECTORY}/`, ''));
    } catch { /* 読めない依頼の記録は、承認済みと数えない */ }
  }
  return found;
}

/**
 * まとまり 1 つの承認の 1 枚が、今の正本から作った物と同じか（無いか違えば intake approve は断る）。
 * @returns {Promise<{ unit: string, path: string, state: 'same'|'missing'|'stale' }>}  path は案件の根からの相対パス。
 */
export async function approvalSheetFreshness(root, unitPath, { tier } = {}) {
  const { dir, model } = await readSet(root);
  const unit = unitOf(model, unitPath);
  const result = await compareApprovalSheet(dir, unit.name, { tier });
  return { unit: unit.name, path: `${REQUIREMENT_SET_DIRECTORY}/${VIEW_DIRECTORY_NAME}/${result.path ?? `承認の1枚-${unit.name}.md`}`, state: result.state === 'no-unit' ? 'missing' : result.state };
}

/** 正本の組の表示/ を作り直す（intake の answer・question add・approve がまとまりの文書を書いた後に呼ぶ。取り込みと同じ）。 */
export async function refreshRequirementViews(root, { tier } = {}) {
  const dir = pathInside(root, REQUIREMENT_SET_DIRECTORY);
  if (!await exists(dir)) return null;
  return writeRequirementViews(dir, { tier });
}

// 承認が止まった時の、理由ごとの次の手（承認のコマンドの断りの文に出す）。
export const NEXT_STEPS = Object.freeze({
  // 雛形の残り・覆っていない非機能の観点・重い観点の仮の答え・答える人の無い未決（requirements check の template-row-left ほかの行に場所がある）。
  // 文は requirements-next-steps.mjs の AI_FILL_STEP（intake create・requirements check・views・Stop hook の次の手と同じ文）。
  template: AI_FILL_STEP,
  // 止める未決・画面の答えの無い重い問い・印の無い重い前提
  screen: '回答の画面を作り直して（requirements views --tier 2|3 --write）答える人に渡し、答えの書き出しを requirements import で取り込んで正本に反映する',
  // 後で決めてよいかを確かめていない重い問い
  deferral: '回答の画面を作り直して（requirements views --tier 2|3 --write）その問いに答える人に渡し、「〈ID〉は〈決める時〉に決めてよい」の印をもらって requirements import で取り込む（× ？ なら AI が決める時を作る前に直す）。道具が依頼から立てた問いは、印でなく問いそのものが画面に出るので、答え（決まっていなければ「分からない」の続き）をもらう',
  // 承認の 1 枚が無いか古い
  staleSheet: '表示を作り直して（requirements views --tier 2|3 --write）、作り直した承認の 1 枚を人に見せてから承認し直す',
  // 画面があるのに画面の移り変わりの表に行が無い（文は requirements-next-steps.mjs の SCREEN_TRANSITIONS_STEP。点検の知らせの次の手と同じ文）
  screenTransitions: `AI が ${SCREEN_TRANSITIONS_STEP}`,
  unreadable: 'AI が未決の「承認」の列を「止める（まとまり名）」「止める（全部）」「止めない」のどれかに直す',
  importIntegrity: '回答の記録の「画面からの取り込み」の節か取り込みの記録（取り込みの記録.json）の書き換えを git で戻す（requirements check の answer-import-* の行に場所がある）',
  unrecorded: 'docs/product/requirements/変更/ の記録の「触れる ID」の表に、変わった ID を書く',
});

// 取り出しの行を決まった形にする（行番号は入れない。前後の行を足しても指紋は変わらない）。
const normalizedRow = row => ({ document: row.document, h2: row.section?.h2 ?? null, h3: row.section?.h3 ?? null, header: [...row.header], cells: [...row.cells] });

// 行（文書と行番号の順に並べた物）を鍵ごとの決まった形にする。鍵は行の ID（ID の無い行は「文書#見出し#先頭のセル」。同じ鍵が続けば #2 …）。
function keyedRows(rows) {
  const keyed = {};
  for (const row of rows) {
    const base = row.id ?? `${row.document}#${[row.section?.h2, row.section?.h3].filter(Boolean).join('/')}#${row.cells[0] ?? ''}`;
    let key = base;
    for (let count = 2; Object.hasOwn(keyed, key); count += 1) key = `${base}#${count}`;
    keyed[key] = normalizedRow(row);
  }
  return keyed;
}

// 決まった形の行 1 つの指紋。
const rowFingerprint = row => sha256(JSON.stringify(row));

// 行の指紋（鍵は keyedRows と同じ）。
function rowFingerprints(rows) {
  return Object.fromEntries(Object.entries(keyedRows(rows)).map(([key, row]) => [key, rowFingerprint(row)]));
}

// ---- 承認の後に「機能とデータの対応」に増えた空欄の列（比べる側だけの見方。指紋の作り方と受領証の形は変えない） ----
// 後の依頼が新しいデータの列を足すと、前に承認した機能の行にも空欄のセルが増える（空欄 = そのデータに触らない）。
// その行を、空欄の列（見出しとセルの組）を落とした形に戻すと承認の時の指紋と同じになる時だけ、変わっていないと見る。

// 取り出しの行が「機能とデータの対応」の表の行か。見分けはモデルの dataMatrix（22-データ の、2 列目からの見出しが全部「ID 名前」の表）と
// 同じで、さらに見出し 2 が雛形の名前の時だけ。ID の列を持つ行と、ほかの表の行は入らない。
// 見出しの ID（モデルが見出しから読んだ dataMatrix.columns の id）が表の中で重なる時は、どの行も緩めない
// （同じ ID の列が 2 つあると、モデルは後の列の印で読むので、空欄の列を足すだけで前の列の印が読みから消える）。
function isDataMatrixRow(model, row) {
  const matrix = model?.dataMatrix;
  if (!matrix || row.id !== null || row.document !== matrix.document) return false;
  if (row.section?.h2 !== DATA_MATRIX_HEADING || (row.section?.h3 ?? null) !== null) return false;
  if (new Set(matrix.columns.map(column => column.id)).size !== matrix.columns.length) return false;
  return matrix.rows.some(entry => entry.line === row.line);
}

// 空欄の列を落とした形の候補（決まった数だけ。組み合わせの総当たりはしない）: 右端から続く空欄を 1 つずつ落とした形と、空欄を全部落とした形。
// 空欄は、読み取りの後のセルが空文字の時だけ（「—」・見えない字・注記は空欄でない）。先頭の列（機能の名前）は落とさない。
function blankColumnsDropped(row) {
  const blank = row.cells.map((value, index) => index > 0 && value === '');
  const keep = test => ({ ...row, header: row.header.filter((_, index) => test(index)), cells: row.cells.filter((_, index) => test(index)) });
  const forms = [];
  for (let end = row.cells.length - 1; end >= 1 && blank[end]; end -= 1) forms.push(keep(index => index < end));
  if (blank.some(Boolean)) forms.push(keep(index => !blank[index]));
  return forms;
}

// 今の行を、前に固定した指紋（approved）と比べる時の形。今の形の指紋が同じならそのまま。違っても、対応の表の行で、
// 空欄の列を落とした形の指紋が同じなら、その形。どちらでもなければ今の形（変わった行として出る）。
function rowSeenFrom(model, row, normalized, approved) {
  if (typeof approved !== 'string' || rowFingerprint(normalized) === approved || !isDataMatrixRow(model, row)) return normalized;
  return blankColumnsDropped(normalized).find(form => rowFingerprint(form) === approved) ?? normalized;
}

// まとまりの共有の正本の行の指紋を、前に固定した行の指紋（approvedRows。無ければ今の形のまま）から見た形で作る。
// 全体の指紋（sha256）も、変わっていないと見た行をその形に置き換えた並びで作る（行の差が無い事だけでは合格にならず、
// 行の順の入れ替え・増減は全体の指紋が違って要確認になる）。
function scopeDigestSeenFrom(model, unitPath, approvedRows) {
  const unit = unitOf(model, unitPath);
  const rows = sharedScopeRows(model, unit);
  const fixed = isPlain(approvedRows) ? approvedRows : null;
  const seen = Object.entries(keyedRows(rows)).map(([key, normalized], index) => [key, fixed && Object.hasOwn(fixed, key) ? rowSeenFrom(model, rows[index], normalized, fixed[key]) : normalized]);
  return {
    unit: `${REQUIREMENT_SET_DIRECTORY}/${unit.path}`, method: SCOPE_METHOD, sha256: sha256(JSON.stringify(seen.map(([, row]) => row))),
    rows: Object.fromEntries(seen.map(([key, row]) => [key, rowFingerprint(row)])),
  };
}

// まとまりの取り出しのうち、共有の正本の行（文書と行番号の順）。
function sharedScopeRows(model, unit) {
  // まとまりの文書と、まとまりに結ぶ 1 件 1 文書（要求の文書）は共有の正本でない（unitRowsDigest が固定する）。
  const unitPaths = new Set(model.units.flatMap(entry => [entry.path, ...(entry.documents ?? [])]).filter(Boolean));
  const shared = new Set(model.documents.filter(document => document.unit === null && !unitPaths.has(document.path) && !EXCLUDED_PARTS.includes(document.part)).map(document => document.path));
  const scope = extractRequirementScope(model, unit.definitions);
  return scope.rows.filter(row => shared.has(row.document))
    .sort((a, b) => compareCodePoints(a.document, b.document) || a.line - b.line);
}

/**
 * まとまりの取り出しの共有の正本の行を、鍵ごとの決まった形（文書・見出し・列の名前・セル）で返す（純粋な関数）。
 * 鍵は requirementScopeDigest の rows と同じ。承認した範囲の確かめの頁が、今の行の中身を見せるのに使う。
 * @returns {Record<string, { document: string, h2: string|null, h3: string|null, header: string[], cells: string[] }>}
 */
export function requirementScopeRows(model, unitPath) {
  return keyedRows(sharedScopeRows(model, unitOf(model, unitPath)));
}

/**
 * まとまりの承認で固定する、共有の正本の取り出しの指紋（純粋な関数）。
 * rows の鍵は行の ID（ID の無い行は「文書#見出し#先頭のセル」。同じ鍵が続けば #2 …）。値はその行の決まった形の JSON の sha256。
 * @param {object} model  parseRequirementSet の結果
 * @param {string} unitPath  まとまりの文書のパス
 * @returns {{ unit: string, method: string, sha256: string, rows: Record<string, string> }}  unit は案件の根からのまとまりの文書のパス。
 */
export function requirementScopeDigest(model, unitPath) {
  return scopeDigestSeenFrom(model, unitPath, null);
}

/**
 * まとまりの文書の中の行（全部の表の行と、受入条件の「- AC-NN: 本文」の行）の指紋（純粋な関数）。
 * 鍵の作り方と決まった形は requirementScopeDigest の rows と同じ（受入条件は見出し「受入条件」・見出しの行なし・セル [ID, 本文] の行と見る）。
 * 表と受入条件の外の文（依頼の要約・質問台帳など）は入れない（受領証の artifactHashes のファイル全体の sha256 が見る）。
 * @param {object} model  parseRequirementSet の結果
 * @param {string} unitPath  まとまりの文書のパス
 * @returns {Record<string, string>}
 */
export function unitRowsDigest(model, unitPath) {
  const unit = unitOf(model, unitPath);
  // まとまりに結ぶ 1 件 1 文書（要求/REQ-NN-<題>.md。model の unit.documents）も、まとまりの文書と同じに固定する。
  const linked = unit.documents ?? [];
  const owned = new Set([unit.path, ...linked]);
  const rows = [];
  for (const path of linked) {
    // 文書 1 件の定義（front matter の欄）と本文の全体（表の外の文と見出し）の sha256 を、文書の ID の行にする（本文を直すとその ID が変わる）。
    const definition = Object.values(model.definitions).find(candidate => candidate.document === path && typeof candidate.body !== 'string');
    const prose = (model.prose ?? []).filter(entry => entry.document === path).map(entry => `${entry.line}\u0000${entry.text}`).join('\n');
    const columns = definition ? Object.entries(definition.columns).sort(([a], [b]) => compareCodePoints(a, b)) : [];
    rows.push({ document: path, line: definition?.line ?? 0, section: { h2: definition?.section?.h2 ?? null, h3: null }, header: ['ID', ...columns.map(([name]) => name), '本文'],
      cells: [definition?.id ?? path, ...columns.map(([, value]) => value), sha256(prose)], id: definition?.id ?? null });
  }
  for (const table of model.tables) {
    if (!owned.has(table.document)) continue;
    const idIndex = table.header.findIndex(name => name === 'ID' || name.endsWith('ID'));
    for (const row of table.rows) {
      const id = idIndex >= 0 && ID_KEY.test(row.cells[idIndex]) ? row.cells[idIndex] : null;
      rows.push({ document: table.document, line: row.line, section: table.section, header: table.header, cells: row.cells, id });
    }
  }
  for (const definition of Object.values(model.definitions)) {
    if (!owned.has(definition.document) || typeof definition.body !== 'string') continue;
    rows.push({ document: definition.document, line: definition.line, section: { h2: '受入条件', h3: null }, header: [], cells: [definition.id, definition.body], id: definition.id });
  }
  const order = path => (path === unit.path ? -1 : linked.indexOf(path));
  rows.sort((a, b) => order(a.document) - order(b.document) || a.line - b.line || compareIds(a.id ?? '', b.id ?? ''));
  return rowFingerprints(rows);
}

// ---- 製品全体の行（要求と番号で結ばれず、取り出しに入らない行）の固定 ----
// 非機能の値・範囲の作る作らない・目標の測り方・利用者・背景と目的の文・要求に結ばない全体の決まりは、まとまりの取り出しに入らない。
// 承認の時にその行の指紋を鍵ごとに受領証の productRows（任意の欄）へ書き、承認の後に変わった・消えた時だけ要確認にする
// （足しただけの行は止めず、点検の知らせで言う）。rows・全体の指紋・版の作り方は変えない。欄の無い受領証とは比べない。
const PRODUCT_PART = '製品';
const OVERALL_PART = '全体';
// 番号を持つ行: 文書の種類・見出し 2・番号の種類・指紋に入れる列。unlinked は、その列に番号がある行（要求に結ぶ行）を固定しない列。
// 同じ表の、ID の列が番号の形でない行（「未確定」・空・「—」・小文字・注記つきなど）も集める。鍵は「文書#見出し#name の列のセル」
// （同じ鍵が続けば #2 …）で、指紋に入れる列は番号の行と同じ。content の列が全部、空か「未確定」の行は、まだ何も書いていない
// 雛形の行と見て数えない。
const PRODUCT_ID_ROWS = Object.freeze([
  Object.freeze({ part: OVERALL_PART, h2: '非機能', kind: 'NF', columns: Object.freeze(['観点', '値']), name: '観点', content: Object.freeze(['値']) }),
  Object.freeze({ part: OVERALL_PART, h2: '業務の決まり', kind: 'BR', columns: Object.freeze(['決まり']), unlinked: '要求', name: '決まり', content: Object.freeze(['決まり']) }),
  Object.freeze({ part: PRODUCT_PART, h2: '目標と測り方', kind: 'G', columns: Object.freeze(['目標', '測り方']), name: '目標', content: Object.freeze(['目標', '測り方']) }),
]);
const TEMPLATE_CELL = '未確定';
const isUnwrittenCell = cell => cell === null || cell === undefined || ['', TEMPLATE_CELL].includes(String(cell).trim());
// 番号の無い行（目的と範囲の文書）: 鍵は「文書#見出し#先頭のセル」。
const PRODUCT_NAMED_ROWS = Object.freeze([
  Object.freeze({ h2: '範囲', columns: Object.freeze(['範囲', '作る・作らない']) }),
  Object.freeze({ h2: '利用者と関係者', columns: Object.freeze(['呼び名', '役割', '人数', '使う場面']) }),
]);
// 文で固定する節（段落ごと。鍵に文の指紋の先頭を入れるので、直した段落は「消えた」と「足した」になる）。出どころの行は入れない。
const PRODUCT_PROSE_HEADING = '背景と目的';
const PROSE_SOURCE_LINE = /^出どころ\s*[:：]/;
const ANY_ID = /[A-Z]+-\d+/;
const NON_FUNCTIONAL_HEADING = '非機能';
// 鍵から、その行のある表（見出し 2 の名前）を引く。番号の鍵は番号の種類から、名前の鍵と文の鍵は「#見出し#」の一番前の物から。
// 番号の表の、番号の形でない行の鍵（「文書#非機能#観点」など）も、範囲の行の鍵と同じに見出しの名前で引く。
const PRODUCT_GROUP_HEADINGS = Object.freeze([...PRODUCT_NAMED_ROWS.map(rule => rule.h2), ...PRODUCT_ID_ROWS.map(rule => rule.h2), PRODUCT_PROSE_HEADING]);
function productGroupOf(key) {
  const text = String(key);
  const numbered = /^([A-Z]+)-\d+$/.exec(text);
  if (numbered) return PRODUCT_ID_ROWS.find(rule => rule.kind === numbered[1])?.h2 ?? null;
  let found = null, at = Infinity;
  for (const h2 of PRODUCT_GROUP_HEADINGS) { const index = text.indexOf(`#${h2}#`); if (index >= 0 && index < at) { found = h2; at = index; } }
  return found;
}
// 鍵が、番号の表の、番号の形でない行の鍵か。
const isUnnumberedKey = key => !ID_KEY.test(String(key)) && PRODUCT_ID_ROWS.some(rule => rule.h2 === productGroupOf(key));
// 製品全体の行 1 つの指紋（指紋に入れる列の名前と、その列のセル。無い列は null）。
const productRowFingerprint = (header, cells) => sha256(JSON.stringify({ header, cells }));
const isFingerprintMap = value => isPlain(value) && Object.values(value).every(print => typeof print === 'string' && HEX64.test(print));

// 今の正本の製品全体の行。eligible は今から固定するならこの鍵になる行（鍵の順）、byId は番号を持つ行の全部
// （まとまりの取り出しに入った行と、要求に結んだ全体の決まりも。固定した鍵を、今の結び方に関わらず番号で引くのに使う）。
function productRowEntries(model, unit) {
  const product = model.documents.find(document => document.part === PRODUCT_PART)?.path ?? null;
  const overall = new Set(model.documents.filter(document => document.part === OVERALL_PART).map(document => document.path));
  const inScope = new Set(Object.keys(keyedRows(sharedScopeRows(model, unit))));
  const eligible = new Map(), byId = new Map();
  const entry = (document, h2, header, cells) => ({ document, h2, h3: null, header: [...header], cells, fingerprint: productRowFingerprint(header, cells) });
  const put = (base, value, kind) => {
    let key = base;
    for (let count = 2; eligible.has(key); count += 1) key = `${base}#${count}`;
    eligible.set(key, { ...value, key, base, kind });
  };
  // 列は見出しの名前で選ぶ。同じ名前の列が 2 つ以上ある時は、全部のセルを並べた形にする（後ろの列に別の値を書く書き換えを、変わった行と見る）。
  const pick = (table, row, names) => names.map(name => {
    const cells = table.header.flatMap((header, index) => (header === name ? [row.cells[index] ?? ''] : []));
    return cells.length === 0 ? null : cells.length === 1 ? cells[0] : cells.join(' ／ ');
  });
  for (const table of model.tables) {
    const part = table.document === product ? PRODUCT_PART : overall.has(table.document) ? OVERALL_PART : null;
    if (!part) continue;
    const h2 = table.section?.h2 ?? null;
    const numbered = PRODUCT_ID_ROWS.find(rule => rule.part === part && rule.h2 === h2);
    const named = part === PRODUCT_PART ? PRODUCT_NAMED_ROWS.find(rule => rule.h2 === h2) : null;
    if (!numbered && !named) continue;
    const idIndex = table.header.indexOf('ID');
    for (const row of table.rows) {
      if (named) { put(`${table.document}#${h2}#${row.cells[0] ?? ''}`, entry(table.document, h2, named.columns, pick(table, row, named.columns)), 'named'); continue; }
      const id = idIndex >= 0 ? row.cells[idIndex] : '';
      const value = entry(table.document, h2, numbered.columns, pick(table, row, numbered.columns));
      if (!new RegExp(`^${numbered.kind}-\\d+$`).test(id)) {
        // 番号の形でない行: 黙って飛ばさずに集める（要求に結ぶ行と、まだ何も書いていない雛形の行は除く）。
        const tied = numbered.unlinked ? ANY_ID.test(pick(table, row, [numbered.unlinked])[0] ?? '') : false;
        if (!tied && !pick(table, row, numbered.content).every(isUnwrittenCell)) put(`${table.document}#${h2}#${pick(table, row, [numbered.name])[0] ?? ''}`, value, 'unnumbered');
        continue;
      }
      if (!byId.has(id)) byId.set(id, { ...value, key: id, base: id, kind: 'id' });
      const linked = numbered.unlinked ? ANY_ID.test(pick(table, row, [numbered.unlinked])[0] ?? '') : false;
      if (!inScope.has(id) && !linked) put(id, value, 'id');
    }
  }
  let headingSeen = false;
  for (const line of model.prose ?? []) {
    if (line.document !== product || line.section?.h2 !== PRODUCT_PROSE_HEADING) continue;
    const text = String(line.text).replace(/\s+/g, ' ').trim();
    // 節の見出しの行そのものは文でない。
    if (!headingSeen && (line.section?.h3 ?? null) === null && text === PRODUCT_PROSE_HEADING) { headingSeen = true; continue; }
    if (!text || PROSE_SOURCE_LINE.test(text)) continue;
    put(`${line.document}#${PRODUCT_PROSE_HEADING}#${sha256(text).slice(0, 12)}`, entry(line.document, PRODUCT_PROSE_HEADING, ['文'], [text]), 'prose');
  }
  return { eligible, byId, find: key => eligible.get(key) ?? byId.get(key) ?? null };
}

/**
 * まとまりの承認で固定する、製品全体の行の指紋（純粋な関数）。鍵は、非機能・要求に結ばない全体の決まり・目標は番号
 * （ID の列が番号の形でない行は「文書#見出し#観点・決まり・目標のセル」。まだ何も書いていない雛形の行は入れない）、
 * 範囲と利用者は「文書#見出し#先頭のセル」（同じ鍵が続けば #2 …）、背景と目的は「文書#背景と目的#文の指紋の先頭 12 桁」。
 * まとまりの取り出し（requirementScopeDigest の rows）に入った番号は入れない（そちらが固定する）。
 * 指紋に入れる列は、非機能は観点と値、全体の決まりは決まり、目標は目標と測り方、範囲は範囲と作る・作らない、利用者は 4 列。
 * 状態・出どころ・理由・決めること・答える人と、足された空欄の列は入らない。
 * @returns {Record<string, string>}
 */
export function productRowsDigest(model, unitPath) {
  const { eligible } = productRowEntries(model, unitOf(model, unitPath));
  return Object.fromEntries([...eligible].map(([key, value]) => [key, value.fingerprint]));
}

// 固定した製品全体の行（fixed）と今の正本の差。changed と removed は要確認にする差、added は足しただけの行（止めない）。
// - 固定した鍵は、今の結び方に関わらず引く（番号の行が後からまとまりの取り出しに入っても、要求に結ばれても「消えた」にしない）。
// - 固定した行と同じ名前の行の追加（範囲・利用者の「鍵#2」）は、足しただけと見ずに変わった行に数える。
// - 重い観点の非機能の行の追加も、変わった行に数える（固定した行を打ち消す行を別の番号で足す書き換えと、確かめで削除を認めた番号を
//   別の値で足し直す書き換えを止める。同じ観点の固定した行がもう無い時も抜けないよう、重い観点の追加は常に数える）。
//   heavy は、その鍵ごとの、同じ観点の固定済みの行の番号（確かめの頁に出す）。
// - shown は、足しただけの行のうち、変わった・消えた行と同じ表の行（確かめの頁に今の中身を出し、確かめの受領証で固定する）。
// - 番号の形でない鍵で固定した行が今は無く、同じ表に、固定していない行で指紋（列の中身）が同じ物がある時は、同じ行と見る
//   （承認の後に「未確定」の番号を本当の番号に直しただけの時に、消えた行と足された行にしない）。find は、その固定した鍵を今の行へ引く。
function productRowsDiff(model, unit, fixed) {
  const entries = productRowEntries(model, unit);
  const { eligible } = entries;
  const changed = [], added = [], removed = [], heavy = {};
  const renumbered = new Map(), taken = new Set();
  const find = key => renumbered.get(key) ?? entries.find(key);
  const aspectOf = value => (value && value.h2 === NON_FUNCTIONAL_HEADING && value.kind !== 'prose' ? String(value.cells[0] ?? '').trim() : null);
  for (const [key, print] of Object.entries(fixed)) {
    const now = find(key);
    if (now) { if (now.fingerprint !== print) changed.push(key); continue; }
    const same = isUnnumberedKey(key) ? [...eligible.values()].find(value => !Object.hasOwn(fixed, value.key) && !taken.has(value.key) && value.h2 === productGroupOf(key) && value.fingerprint === print) : null;
    if (same) { renumbered.set(key, same); taken.add(same.key); } else removed.push(key);
  }
  for (const [key, value] of eligible) {
    if (Object.hasOwn(fixed, key) || taken.has(key)) continue;
    const aspect = aspectOf(value);
    if (value.kind === 'named' && value.base !== key && Object.hasOwn(fixed, value.base)) changed.push(key);
    else if (aspect !== null && HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect)) {
      changed.push(key);
      heavy[key] = Object.keys(fixed).filter(other => aspectOf(find(other)) === aspect).sort(compareIds);
    } else added.push(key);
  }
  const sorted = list => list.sort(compareCodePoints);
  const touched = new Set([...changed, ...removed].map(productGroupOf));
  return { changed: sorted(changed), added: sorted(added), removed: sorted(removed), shown: sorted(added.filter(key => touched.has(productGroupOf(key)))), heavy, find };
}

// 確かめの受領証に書く製品全体の行の固定: 元（baseline）が固定した鍵の今の指紋（消えた鍵は落とす）と、変わった行に数えた
// 追加の鍵（同じ名前の追加と、重い観点の非機能の追加）と、頁に出した足された行（変わった・消えた行と同じ表の行。shown）。
// 頁に出していない表の足された行は固定しない。
function productRowsSeenFrom(model, unit, fixed) {
  const diff = productRowsDiff(model, unit, fixed);
  const rows = {};
  for (const key of [...Object.keys(fixed), ...diff.changed, ...diff.shown]) { const now = diff.find(key); if (now) rows[key] = now.fingerprint; }
  return rows;
}

/**
 * 製品全体の行の今の中身を、鍵ごとの決まった形（文書・見出し・列の名前・セル）で返す（純粋な関数）。keys に渡した鍵
 * （固定した鍵）は、今の結び方に関わらず引く。承認した範囲の確かめの頁が、今の行の中身を見せるのに使う。
 * prose は、背景と目的の今の文（消えた段落は指紋しか残らないので、頁には今の文の全部を出す）。
 * @returns {{ rows: Record<string, { document: string, h2: string|null, h3: null, header: string[], cells: string[] }>, prose: string[] }}
 */
export function requirementProductRows(model, unitPath, keys = []) {
  const { eligible, find } = productRowEntries(model, unitOf(model, unitPath));
  const shape = value => ({ document: value.document, h2: value.h2, h3: null, header: value.header, cells: value.cells.map(cell => cell ?? '（列がありません）') });
  const rows = Object.fromEntries([...eligible].map(([key, value]) => [key, shape(value)]));
  for (const key of keys) { const now = find(key); if (now && !Object.hasOwn(rows, key)) rows[key] = shape(now); }
  // raw は、指紋を作った元の形（無い列は null のまま）。確かめの頁が、前の中身と列ごとに比べるのに使う。
  const raw = Object.fromEntries(Object.keys(rows).map(key => { const now = eligible.get(key) ?? find(key); return [key, { header: [...now.header], cells: [...now.cells] }]; }));
  return { rows, raw, prose: [...eligible.values()].filter(value => value.kind === 'prose').map(value => value.cells[0]) };
}

// ---- 固定した行の中身（指紋を作った元の形）。確かめの頁が「前の中身」を見せるための控えに使う ----
// 欄の名前は受領証の requirementScopes と同じ（rows = 共有の正本の行、productRows = 製品全体の行）。

/**
 * 固定した行の中身 1 つから、受領証に書く指紋を作り直す（純粋な関数。指紋の作り方は承認の時と同じ関数）。
 * rows の形は { document, h2, h3, header, cells }、productRows の形は { header, cells }。ほかの欄は null。
 * @returns {string|null}
 */
export function fixedRowFingerprint(field, form) {
  if (field === 'rows') return rowFingerprint({ document: form.document, h2: form.h2, h3: form.h3, header: form.header, cells: form.cells });
  if (field === 'productRows') return productRowFingerprint(form.header, form.cells);
  return null;
}

/**
 * 範囲（受領証の requirementScopes の 1 つ）が固定した共有の正本の行と製品全体の行の、今の正本での中身（純粋な関数）。
 * 今の中身から作り直した指紋が、範囲の指紋と同じ行だけを返す（違う行・今は無い行は返さない）。共有の行は、空欄の列を落とした形で
 * 固定した行（確かめの元から見た形）なら、その形で返す。まとまりの文書の行（unitRows）は返さない。
 * @returns {{ field: 'rows'|'productRows', key: string, document?: string, h2?: string|null, h3?: string|null, header: string[], cells: (string|null)[] }[]}
 */
export function requirementFixedRows(model, scope) {
  const unit = unitOf(model, scope.unit);
  const found = [];
  if (isPlain(scope.rows)) {
    for (const [key, normalized] of Object.entries(keyedRows(sharedScopeRows(model, unit)))) {
      if (!Object.hasOwn(scope.rows, key)) continue;
      const form = [normalized, ...blankColumnsDropped(normalized)].find(candidate => rowFingerprint(candidate) === scope.rows[key]);
      if (form) found.push({ field: 'rows', key, document: form.document, h2: form.h2, h3: form.h3, header: [...form.header], cells: [...form.cells] });
    }
  }
  if (isFingerprintMap(scope.productRows)) {
    const { eligible, find } = productRowEntries(model, unit);
    for (const [key, print] of Object.entries(scope.productRows)) {
      // 番号の形でない鍵で固定した行は、後から番号が付くと別の鍵になる（productRowsDiff と同じ見方で、同じ表の同じ指紋の行を引く）。
      const candidates = [find(key), ...(isUnnumberedKey(key) ? [...eligible.values()].filter(value => value.h2 === productGroupOf(key)) : [])];
      const now = candidates.find(value => value && value.fingerprint === print);
      if (now) found.push({ field: 'productRows', key, header: [...now.header], cells: [...now.cells] });
    }
  }
  return found;
}

/** 行の鍵が、製品全体の行のうち背景と目的の文の鍵か。 */
export const isProductProseKey = key => String(key).includes(`#${PRODUCT_PROSE_HEADING}#`);

// 変更の記録（変更/）のファイルの並び（正本の組のフォルダーからの相対パス。符号位置の順）。
const changeRecordPaths = model => [...new Set((model.changes ?? []).map(change => change.path))].sort(compareCodePoints);

/**
 * 承認で受領証に書く、まとまり 1 つの固定（共有の正本の取り出しの指紋、まとまりの文書の行の指紋 unitRows、
 * 承認の時点の変更の記録のファイルの並び changeRecords、製品全体の行の指紋 productRows）。changeRecords は、承認の後に変わった ID を、
 * 承認の後に足した変更の記録とだけ照らし合わせるために使う（scopeChangeReview の since）。
 */
export function requirementApprovalScope(model, unitPath) {
  return { ...requirementScopeDigest(model, unitPath), unitRows: unitRowsDigest(model, unitPath), changeRecords: changeRecordPaths(model), productRows: productRowsDigest(model, unitPath) };
}

/**
 * 承認した範囲の確かめの受領証に書く、まとまり 1 つの固定。形は requirementApprovalScope と同じで、共有の正本の行だけを、
 * 確かめの元（baseline。作るものの決定か前の確かめの固定）から見た形で作る: 元と変わっていないと見た「機能とデータの対応」の行
 * （空欄の列が増えただけの行）は、元の指紋のまま固定する。確かめの頁に出していない行の指紋が受領証で変わらないので、
 * 受領証の照合（validScopeConfirmation）は指紋をそのまま比べられ、後の列足しも同じ見方で比べられる。
 * @param {object} model  parseRequirementSet の結果
 * @param {{ unit: string, rows?: Record<string, string> }} baseline
 */
export function requirementConfirmationScope(model, baseline) {
  // 製品全体の行は、元が固定している時だけ固定する（欄の無い前の承認の確かめには足さない）。
  const product = isFingerprintMap(baseline.productRows) ? { productRows: productRowsSeenFrom(model, unitOf(model, baseline.unit), baseline.productRows) } : {};
  return { ...scopeDigestSeenFrom(model, baseline.unit, baseline.rows), unitRows: unitRowsDigest(model, baseline.unit), changeRecords: changeRecordPaths(model), ...product };
}

// 前と今の指紋の差（鍵の符号位置の順）。
function fingerprintDiff(before, after) {
  const changed = [], added = [], removed = [];
  for (const [key, value] of Object.entries(after)) {
    if (!Object.hasOwn(before, key)) added.push(key);
    else if (before[key] !== value) changed.push(key);
  }
  for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) removed.push(key);
  const sorted = list => list.sort(compareCodePoints);
  return { changed: sorted(changed), added: sorted(added), removed: sorted(removed) };
}

/**
 * 承認の後に変わった ID（changed・added・removed）から、下流の要確認と、変更の記録に書かれていない ID を出す（純粋な関数）。
 * needsReview: 変わった ID から downstreamOf でたどった下流（変わった ID 自身は除く）。
 * unrecorded: 変わった ID（ID の形の鍵だけ）のうち、変更/ のどの記録の「触れる ID」の表（model.changes）にも無い物。
 *   since（承認の時点の変更の記録のファイルの並び）を渡すと、その並びに無い記録（承認の後に足した記録）だけと照らし合わせる。
 *   since が無ければ（固定の無い前の受領証）、全部の記録と照らし合わせる。
 * @param {object} model  parseRequirementSet の結果
 * @param {string[]} changedIds
 * @param {{ since?: string[] }} [options]
 * @returns {{ needsReview: string[], unrecorded: string[] }}
 */
export function scopeChangeReview(model, changedIds, { since } = {}) {
  const ids = [...new Set(changedIds)].filter(id => ID_KEY.test(id));
  const fixed = Array.isArray(since) ? new Set(since) : null;
  const touched = new Set((model.changes ?? []).filter(change => !fixed || !fixed.has(change.path)).flatMap(change => change.touches.map(touch => touch.id)));
  return { needsReview: downstreamOf(model, ids), unrecorded: ids.filter(id => !touched.has(id)).sort(compareIds) };
}

/** 案件の正本の組を読んで、承認で受領証に書くまとまりの固定（requirementApprovalScope）を作る。 */
export async function readRequirementScopeDigest(root, unitPath) {
  const { model } = await readSet(root);
  return requirementApprovalScope(model, unitPath);
}

/**
 * 作業記録（session）の product-intent の受領証が固定した取り出しと、まとまりの文書の行（unitRows）が、今の正本と同じか。
 * @returns {Promise<{ state: 'current'|'needs-review'|'none', changed: string[], added: string[], removed: string[], needsReview?: string[], unrecorded?: string[],
 *   unitDocument: { changed: string[], added: string[], removed: string[] }, units: object[], error?: string }>}
 *   none: 受領証が無い・承認でない・requirementScopes が無い。needs-review: 1 つでも指紋が違う（正本が読めない時も）。
 *   changed・added・removed は共有の正本の行とまとまりの文書の行の両方。unitDocument はそのうちまとまりの文書の行の差（由来を分けて見せる）。
 *   unitRows の無い受領証（まとまりの文書の行を固定する前に書いた物）は、共有の正本の行だけで比べる。
 *   needsReview・unrecorded は scopeChangeReview の結果（正本が読めた時だけ）。
 */
export async function approvalScopeStatus(root, session) {
  const none = noScopeStatus();
  const path = pathInside(root, `work/approvals/${session}/product-intent.json`);
  if (!await exists(path)) return none;
  let receipt, bytes;
  try { bytes = await readFile(path); receipt = JSON.parse(bytes.toString('utf8')); } catch { return { ...none, state: 'needs-review', error: `product-intent の受領証が読めない: work/approvals/${session}/product-intent.json` }; }
  if (!receipt || !Array.isArray(receipt.requirementScopes) || !receipt.requirementScopes.length) return none;
  if (!await comparedReceipt(root, session, receipt)) return none;
  let model;
  try { ({ model } = await readSet(root)); }
  catch (error) { return { ...none, state: 'needs-review', error: `要件の正本の組が読めない: ${error.message}` }; }
  const confirmation = await latestScopeConfirmation(root, session, receipt, bytes);
  return { ...requirementScopesStatus(model, confirmation ? confirmation.receipt.requirementScopes : receipt.requirementScopes), confirmation: confirmation?.path ?? null };
}

const noScopeStatus = () => ({ state: 'none', changed: [], added: [], removed: [], needsReview: [], unrecorded: [], unitDocument: { changed: [], added: [], removed: [] }, product: { changed: [], added: [], removed: [] }, units: [] });

// 移行（document-migrate.mjs）が取り消した受領証の理由の頭（その時の依頼は新しい作業記録へ移っている）。
export const MIGRATION_REVOKE_REASON = /^Requirement migrated to doc_format 3 \(round \d+\)/;
// 承認した範囲の確かめ（requirement-scope）の関門と、その受領証のファイルの名前（work/approvals/<作業記録>/requirement-scope-<時刻>.json）。
export const REQUIREMENT_SCOPE_GATE = 'requirement-scope';
export const SCOPE_CONFIRMATION_FILE = /^requirement-scope-[0-9]{8}-[0-9]{6}-[0-9]{3}(?:-[0-9]+)?\.json$/;
const HEX64 = /^[a-f0-9]{64}$/;

/** 作業記録の front matter の状態（読めない・無い時は null）。 */
export async function sessionStatusOf(root, session) {
  try {
    const status = parseFrontmatter(await readFile(pathInside(root, `work/sessions/${session}.md`), 'utf8')).status;
    return typeof status === 'string' && status ? status : null;
  } catch { return null; }
}

/**
 * product-intent の受領証を範囲の点検で比べるか。承認済みは比べる。取り消し済みは、作業記録が進行中でなく（完了・止まった・置き換えた・無い）、
 * 移行の取り消しでない時だけ比べる（進行中の取り消しは、承認の後に答えを変える普通の流れで、取り直しの時の照合に任せる）。
 */
export async function comparedReceipt(root, session, receipt) {
  if (receipt?.decision === 'approved') return true;
  if (receipt?.decision !== 'revoked') return false;
  if (typeof receipt.reason === 'string' && MIGRATION_REVOKE_REASON.test(receipt.reason)) return false;
  return await sessionStatusOf(root, session) !== 'active';
}

const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameFingerprints = (a, b) => isPlain(a) && isPlain(b) && Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, value]) => b[key] === value);

// 2 つの範囲（requirementScopes）の、まとまりごとの共有の行と製品全体の行（productRows）の指紋が違う鍵の集合。
function differingKeys(fromScopes, toByUnit) {
  const keys = new Set();
  for (const from of fromScopes) {
    const to = toByUnit.get(from?.unit);
    for (const field of ['rows', 'productRows']) {
      const before = from?.[field] ?? {}, after = to?.[field] ?? {};
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) if (before[key] !== after[key]) keys.add(key);
    }
  }
  return keys;
}

/** 確かめた鍵の累積（前の確かめの累積と今回の差の鍵の和。符号位置の順）。 */
export const cumulativeConfirmedKeys = (previousKeys, diff) => [...new Set([...(previousKeys ?? []), ...diff.map(entry => entry.key)])].sort(compareCodePoints);

/**
 * 確かめの受領証が、今の product-intent の受領証（bytes の sha256 が basedOn）と、その前に使える確かめ（previous。無ければ null）に
 * 続く物として使えるか（純粋な関数）。使うのは次の全部を満たす時だけ:
 * - gate・sessionId・decision・route（会話）・basedOn・頁の版・差・確かめた鍵の累積（confirmedKeys）・前の確かめ（previousConfirmation）がそろう
 * - previousConfirmation が previous の path と sha256 と同じ（前が無ければ null）
 * - まとまりの集合が product-intent と同じで、product-intent に unitRows があれば確かめにも同じ値がある
 * - confirmedKeys が「前の確かめの confirmedKeys」と「今回の差の鍵」の和とちょうど同じ
 * - product-intent と違う共有の行の鍵が全部 confirmedKeys にあり、前の確かめ（無ければ product-intent）と違う鍵が全部今回の差にある
 */
export function validScopeConfirmation(confirmation, { session, receipt, basedOn, previous = null }) {
  if (!isPlain(confirmation) || confirmation.schemaVersion !== 1 || confirmation.gate !== REQUIREMENT_SCOPE_GATE || confirmation.sessionId !== session || confirmation.decision !== 'approved') return false;
  const route = confirmation.route;
  if (!isPlain(route) || route.via !== 'chat' || typeof route.entryId !== 'string' || !route.entryId || !HEX64.test(route.quoteSha256 ?? '')) return false;
  if (confirmation.basedOn !== basedOn || !HEX64.test(confirmation.pageVersion ?? '') || Number.isNaN(Date.parse(confirmation.decidedAt ?? ''))) return false;
  if (!Array.isArray(confirmation.scopeDiff) || !confirmation.scopeDiff.length || confirmation.scopeDiff.some(entry => !isPlain(entry) || typeof entry.key !== 'string')) return false;
  const link = confirmation.previousConfirmation;
  if (previous ? !(isPlain(link) && link.path === previous.path && link.sha256 === previous.sha256) : link !== null) return false;
  const confirmed = confirmation.confirmedKeys;
  if (!Array.isArray(confirmed) || confirmed.some(key => typeof key !== 'string')) return false;
  const expected = cumulativeConfirmedKeys(previous?.receipt?.confirmedKeys, confirmation.scopeDiff);
  if (confirmed.length !== expected.length || [...confirmed].sort(compareCodePoints).some((key, index) => key !== expected[index])) return false;
  const scopes = confirmation.requirementScopes;
  const approved = receipt?.requirementScopes;
  if (!Array.isArray(scopes) || !Array.isArray(approved) || scopes.length !== approved.length) return false;
  const byUnit = new Map(scopes.map(scope => [scope?.unit, scope]));
  if (byUnit.size !== scopes.length) return false;
  for (const original of approved) {
    const scope = byUnit.get(original?.unit);
    if (!isPlain(scope) || scope.method !== SCOPE_METHOD || !HEX64.test(scope.sha256 ?? '') || !isPlain(scope.rows)) return false;
    if (isPlain(original.unitRows) && !sameFingerprints(original.unitRows, scope.unitRows)) return false;
    // 製品全体の行の固定は、作るものの決定が持つ時だけ確かめも持つ（形の違う物・片方だけの物は使わない）。
    const fixesProduct = Object.hasOwn(original ?? {}, 'productRows');
    if (fixesProduct !== Object.hasOwn(scope, 'productRows')) return false;
    if (fixesProduct && !(isFingerprintMap(original.productRows) && isFingerprintMap(scope.productRows))) return false;
  }
  const confirmedSet = new Set(confirmed);
  for (const key of differingKeys(approved, byUnit)) if (!confirmedSet.has(key)) return false;
  const diffKeys = new Set(confirmation.scopeDiff.map(entry => entry.key));
  for (const key of differingKeys(previous ? previous.receipt.requirementScopes : approved, byUnit)) if (!diffKeys.has(key)) return false;
  return true;
}

/** 作業記録の確かめの受領証（requirement-scope-*.json）を全部読む（読めない物は value: null）。並びはファイルの名前の順。 */
export async function readScopeConfirmations(root, session) {
  let names;
  try { names = await readdir(pathInside(root, `work/approvals/${session}`)); } catch { return []; }
  const list = [];
  for (const name of names.filter(name => SCOPE_CONFIRMATION_FILE.test(name)).sort(compareCodePoints)) {
    const relative = `work/approvals/${session}/${name}`;
    try { const bytes = await readFile(pathInside(root, relative)); list.push({ path: relative, sha256: createHash('sha256').update(bytes).digest('hex'), value: JSON.parse(bytes.toString('utf8')) }); }
    catch { list.push({ path: relative, sha256: null, value: null }); }
  }
  return list;
}

/**
 * 今の product-intent の受領証（bytes）に対して使える、最も新しい確かめの受領証（無ければ null）。
 * 確かめは鎖: 決めた時刻の順にたどり、前に使えた確かめ（previousConfirmation）に続き、確かめた鍵の累積が合う物だけを使う。
 * 鎖から外れた物（前の確かめの指紋が合わない・累積を偽った・形の違う物）は使わない。
 * @returns {Promise<null | { path: string, sha256: string, receipt: object }>}
 */
export async function latestScopeConfirmation(root, session, receipt, bytes) {
  const basedOn = createHash('sha256').update(bytes).digest('hex');
  const candidates = (await readScopeConfirmations(root, session)).filter(entry => isPlain(entry.value) && entry.value.basedOn === basedOn && !Number.isNaN(Date.parse(entry.value.decidedAt ?? '')));
  candidates.sort((a, b) => Date.parse(a.value.decidedAt) - Date.parse(b.value.decidedAt) || compareCodePoints(a.path, b.path));
  // 鎖の次は、残りのうち今の last に続く物（同じ時刻の物があっても名前の順に頼らない）。同じ前に続く物が複数あれば早い物を使う。
  let last = null;
  const remaining = [...candidates];
  for (;;) {
    const index = remaining.findIndex(entry => validScopeConfirmation(entry.value, { session, receipt, basedOn, previous: last }));
    if (index < 0) break;
    const [entry] = remaining.splice(index, 1);
    last = { path: entry.path, sha256: entry.sha256, receipt: entry.value };
  }
  return last;
}

/**
 * 前の product-intent の受領証（decision が approved でも revoked でも）が固定した requirementScopes と、今の正本を比べる
 * （承認を取り直す時に、変更の記録の照合が消えないようにする）。比べ方は approvalScopeStatus と同じ。
 * @returns {Promise<null | ReturnType<typeof requirementScopesStatus>>}  受領証が無いか、requirementScopes が無ければ null。
 *   受領証が読めない時は例外（承認を取り直す前に直す）。
 */
export async function previousApprovalScopeStatus(root, session) {
  const relative = `work/approvals/${session}/product-intent.json`;
  const path = pathInside(root, relative);
  if (!await exists(path)) return null;
  let receipt, bytes;
  try { bytes = await readFile(path); receipt = JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error(`前の承認の受領証（${relative}）が読めないため、承認の後に変わった ID を確かめられません。受領証を git で戻してください。`); }
  if (!receipt || !Array.isArray(receipt.requirementScopes) || !receipt.requirementScopes.length) return null;
  const { model } = await readSet(root);
  // 今の受領証に使える確かめの受領証があれば、その範囲と比べる（確かめの後に足した変更の記録とだけ照らす）。
  const confirmation = await latestScopeConfirmation(root, session, receipt, bytes);
  return requirementScopesStatus(model, confirmation ? confirmation.receipt.requirementScopes : receipt.requirementScopes);
}

/**
 * 受領証の requirementScopes と今の正本（parseRequirementSet の結果）を比べる（純粋な関数）。返す形は approvalScopeStatus と同じ。
 * @param {object} model
 * @param {object[]} requirementScopes
 */
export function requirementScopesStatus(model, requirementScopes) {
  const changed = new Set(), added = new Set(), removed = new Set(), units = [], unrecordedIds = new Set();
  const documentChanged = new Set(), documentAdded = new Set(), documentRemoved = new Set();
  const productChanged = new Set(), productAdded = new Set(), productRemoved = new Set();
  const isFingerprints = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  // 変更の記録との照らし合わせは、まとまりの固定ごとに、承認の時点の記録の並び（changeRecords）の後に足した記録とだけ行う。
  const recordUnrecorded = (approved, keys) => {
    const since = Array.isArray(approved.changeRecords) ? approved.changeRecords : undefined;
    for (const id of scopeChangeReview(model, keys, { since }).unrecorded) unrecordedIds.add(id);
  };
  for (const approved of requirementScopes) {
    const approvedUnitRows = isFingerprints(approved.unitRows) ? approved.unitRows : null;
    // 製品全体の行の固定（productRows）。欄の無い受領証（この固定の前の承認）とは比べない。欄があるのに形が違う受領証は、
    // 欄が無い物と同じには扱わず、確かめられない物として要確認にする。
    const fixesProduct = Object.hasOwn(approved ?? {}, 'productRows');
    if (fixesProduct && !isFingerprintMap(approved.productRows)) {
      units.push({ unit: approved.unit, state: 'needs-review', error: '承認の受領証の、製品全体の決まりの行の固定（productRows）の形が違う' });
      continue;
    }
    let current, currentUnitRows, product;
    // 共有の正本の行は、固定した指紋から見た形で比べる（「機能とデータの対応」に増えた空欄の列だけを、変わっていないと見る）。
    try { current = scopeDigestSeenFrom(model, approved.unit, approved.method === SCOPE_METHOD ? approved.rows : null); currentUnitRows = approvedUnitRows ? unitRowsDigest(model, approved.unit) : null;
      if (fixesProduct) { const { find, ...diff } = productRowsDiff(model, unitOf(model, approved.unit), approved.productRows); product = diff; } else product = null; }
    catch (error) {
      units.push({ unit: approved.unit, state: 'needs-review', error: error.message });
      for (const key of Object.keys(approved.rows ?? {})) removed.add(key);
      for (const key of Object.keys(approvedUnitRows ?? {})) { removed.add(key); documentRemoved.add(key); }
      for (const key of Object.keys(fixesProduct ? approved.productRows : {})) { removed.add(key); productRemoved.add(key); }
      recordUnrecorded(approved, [...Object.keys(approved.rows ?? {}), ...Object.keys(approvedUnitRows ?? {}), ...Object.keys(fixesProduct ? approved.productRows : {})]);
      continue;
    }
    // 空の固定なのに、今の正本に固定する行がある: 承認の時に行が 1 つも無かったとは見ず、形の違う欄と同じに扱う。
    if (product && !Object.keys(approved.productRows).length && (product.added.length || product.changed.length)) {
      units.push({ unit: approved.unit, state: 'needs-review', error: '承認の受領証の、製品全体の決まりの行の固定（productRows）が空なのに、今の正本には固定する行がある' });
      continue;
    }
    const shared = fingerprintDiff(approved.rows ?? {}, current.rows);
    // unitRows の無い前の受領証は、まとまりの文書の行を比べない（document: null）。
    const document = approvedUnitRows ? fingerprintDiff(approvedUnitRows, currentUnitRows) : null;
    const sharedSame = approved.method === current.method && approved.sha256 === current.sha256;
    const documentSame = !document || (!document.changed.length && !document.added.length && !document.removed.length);
    // 製品全体の行は、変わった・消えた時だけ要確認（足しただけの行は止めず、product.added に出すだけ。added の和にも入れない）。
    const productSame = !product || (!product.changed.length && !product.removed.length);
    const stopping = key => (key === 'added' ? [] : product?.[key] ?? []);
    const union = key => [...new Set([...shared[key], ...(document?.[key] ?? []), ...stopping(key)])].sort(compareCodePoints);
    units.push({ unit: approved.unit, state: sharedSame && documentSame && productSame ? 'current' : 'needs-review', changed: union('changed'), added: union('added'), removed: union('removed'), shared, document, product });
    if (product) { product.changed.forEach(key => { changed.add(key); productChanged.add(key); }); product.added.forEach(key => productAdded.add(key)); product.removed.forEach(key => { removed.add(key); productRemoved.add(key); }); }
    for (const diff of [shared, document].filter(Boolean)) {
      diff.changed.forEach(key => changed.add(key)); diff.added.forEach(key => added.add(key)); diff.removed.forEach(key => removed.add(key));
    }
    if (document) { document.changed.forEach(key => documentChanged.add(key)); document.added.forEach(key => documentAdded.add(key)); document.removed.forEach(key => documentRemoved.add(key)); }
    const last = units[units.length - 1];
    recordUnrecorded(approved, [...last.changed, ...last.added, ...last.removed]);
  }
  const sorted = set => [...set].sort(compareCodePoints);
  const state = units.some(unit => unit.state !== 'current') ? 'needs-review' : 'current';
  const { needsReview } = scopeChangeReview(model, [...changed, ...added, ...removed]);
  const unrecorded = [...unrecordedIds].sort(compareIds);
  return {
    state, changed: sorted(changed), added: sorted(added), removed: sorted(removed), needsReview, unrecorded,
    unitDocument: { changed: sorted(documentChanged), added: sorted(documentAdded), removed: sorted(documentRemoved) },
    product: { changed: sorted(productChanged), added: sorted(productAdded), removed: sorted(productRemoved) }, units,
    ...(units.find(unit => unit.error) ? { error: units.find(unit => unit.error).error } : {}),
  };
}

/** 案内文で使う、製品全体の行の呼び名（どの文書の何の事かを普段の言葉で言う）。 */
export const PRODUCT_ROWS_LABEL = '製品全体の決まり（非機能の値、範囲の作る・作らない、目標と測り方、利用者、背景と目的、要求に結ばない全体の業務の決まり）';
// 重い観点の非機能の行が足された時に、案内文に添える言葉（足しただけでも止める理由を言う）。
export const HEAVY_ADDED_NOTE = `承認の後に足された、重い観点（${HEAVY_NON_FUNCTIONAL_ASPECTS.join('、')}）の非機能の行（承認した値を打ち消しうるので、足しただけでも確かめる）`;
// 承認の後に、製品全体の行が足されただけの時の知らせ（失敗ではない）の code。
export const PRODUCT_ROWS_ADDED_CODE = 'approval-product-rows-added';

/**
 * 要確認のまとまり 1 つ（requirementScopesStatus の units の要素）の次の手の文（純粋な関数）。
 * まとまりの文書の行に差がある・読めない時は作るものの決定の取り直し（intake approve）、共有の正本の行だけの差なら
 * 承認した範囲の確かめ（approval page --gate requirement-scope）を案内する。
 */
export function scopeNextStep(session, unit) {
  const document = unit?.document;
  const documentChanged = Boolean(unit?.error) || Boolean(document && (document.changed.length || document.added.length || document.removed.length));
  const product = unit?.product, shared = unit?.shared;
  const productChanged = Boolean(product && (product.changed.length || product.removed.length));
  const sharedChanged = Boolean(shared && (shared.changed.length || shared.added.length || shared.removed.length));
  // 承認の時に人が頁で見ていない行（製品全体の決まり）の差は、共有の正本の行の差と言い分ける。
  // 重い観点の非機能の行が足された時は、足されたと言う（変わった・消えたとだけ言わない）。
  const heavy = new Set(Object.keys(product?.heavy ?? {}));
  const onlyHeavy = productChanged && !product.removed.length && product.changed.every(key => heavy.has(key));
  const productWhat = onlyHeavy ? `${PRODUCT_ROWS_LABEL}に、承認の後に重い観点の非機能の行が足された` : `${PRODUCT_ROWS_LABEL}が、承認の後に変わったか消えたか、重い観点の非機能の行が足された`;
  const what = !productChanged ? '共有の正本の行だけが変わったので'
    : heavy.size ? (sharedChanged ? `${productWhat}うえ、共有の正本の行も変わったので` : `${productWhat}ので`)
      : sharedChanged ? `${PRODUCT_ROWS_LABEL}と、共有の正本の行が変わったので` : `${PRODUCT_ROWS_LABEL}が、承認の後に変わったか消えたので`;
  return documentChanged
    ? 'まとまりの文書の行が変わったので、変わった行を人に見せて作るものの決定を取り直す（node tools/harness.mjs intake approve --id <依頼の ID> を人の承認の言葉で）'
    : `${what}、差の行を人に見せて承認した範囲を確かめる（node tools/harness.mjs approval page --session ${session} --gate ${REQUIREMENT_SCOPE_GATE} --write で頁を作って人に見せ、人の承認の言葉で approval create --session ${session} --gate ${REQUIREMENT_SCOPE_GATE} --via chat）`;
}

// 要確認の詳細に足す、製品全体の行の差（無ければ空）。
function productDetail(unit) {
  const ids = [...(unit.product?.changed ?? []), ...(unit.product?.removed ?? [])];
  const heavy = Object.keys(unit.product?.heavy ?? {});
  return (ids.length ? `そのうち${PRODUCT_ROWS_LABEL}の行: ${ids.join('、')}。` : '')
    + (heavy.length ? `${HEAVY_ADDED_NOTE}: ${heavy.join('、')}。` : '');
}

// 作業記録のフォルダー名（点で始まる物と、パスの区切りを含む物は読まない。名前は日本語を含みうる）。
const SESSION_NAME = /^[^./\\][^/\\]*$/;

/**
 * 案件の承認の要確認を、要件の正本の点検（requirements check）の失敗の形で返す。
 * work/approvals/<作業記録>/product-intent.json のうち requirementScopes を持つ承認ごとに approvalScopeStatus を呼び、
 * needs-review のまとまりごとに 1 件（code: approval-scope-changed）にする。表示/ と 点検の結果.md には入れない
 * （表示が work/approvals に左右されないようにする。点検のコマンドの枝で足す）。
 * @param {string} root  案件の根
 * @returns {Promise<{ code: string, document: string|null, line: null, id: null, detail: string, session: string, unit: string|null,
 *   changed: string[], added: string[], removed: string[], needsReview: string[], unrecorded: string[] }[]>}
 *   document はまとまりの文書の正本の組のフォルダーからの相対パス。並びは作業記録の名前、まとまりの順。
 */
export async function approvalScopeErrors(root) {
  return (await approvalScopeFindings(root)).errors;
}

/**
 * 案件の承認の要確認（errors。approvalScopeErrors と同じ）と、承認の後に製品全体の行が足されただけの知らせ（notices。失敗ではない）。
 * 知らせは、要確認でないまとまりにも出す（足した行は承認の時に人が見ていないので、点検のたびに言う）。
 * together は、まとめて確かめられそうな依頼が 2 件以上ある時の案内（scopeTogetherNotice。無ければ null）。点検の JSON には入れず、
 * 点検の stderr と会話の終わりの点検の知らせが、同じ差を依頼の数だけ並べずに 1 つにまとめるのに使う。
 * @returns {Promise<{ errors: object[], notices: { code: string, document: string|null, line: null, id: null, detail: string, session: string, unit: string, added: string[] }[],
 *   together: null | { sessions: string[], ids: string[], summary: string, line: string } }>}
 */
export async function approvalScopeFindings(root) {
  const approvals = pathInside(root, 'work/approvals');
  let sessions;
  try { sessions = (await readdir(approvals, { withFileTypes: true })).filter(entry => entry.isDirectory() && SESSION_NAME.test(entry.name)).map(entry => entry.name).sort(compareCodePoints); }
  catch (error) { if (error.code === 'ENOENT') return { errors: [], notices: [], together: null }; throw error; }
  let model = null;
  try { ({ model } = await readSet(root)); } catch { model = null; }
  const errors = [], notices = [], confirmable = [];
  const list = values => (values.length ? values.join('、') : '無し');
  for (const session of sessions) {
    const status = await approvalScopeStatus(root, session);
    for (const unit of status.units ?? []) {
      const added = unit.product?.added ?? [];
      if (!added.length) continue;
      notices.push({
        code: PRODUCT_ROWS_ADDED_CODE, document: setRelative(unit.unit), line: null, id: null, session, unit: unit.unit, added,
        detail: `作業記録 ${session} で承認したまとまり ${unit.unit} の承認の後に、${PRODUCT_ROWS_LABEL}に行が足された: ${added.join('、')}。`
          + '足しただけなので承認は止めない（承認した行が変わった・消えた時は要確認になる）。足した行は、この承認の時に人が見ていない。'
          + '足した行が承認した行を打ち消していないか（例: 範囲に「上の行は取りやめる」と足す、背景と目的に「ただし…取りやめ」と足す）は、人が読んで確かめる',
      });
    }
    if (status.state !== 'needs-review') continue;
    const units = status.units.filter(unit => unit.state !== 'current');
    if (!units.length) {
      errors.push({ code: APPROVAL_SCOPE_ERROR_CODE, document: null, line: null, id: null, session, unit: null, changed: [], added: [], removed: [], needsReview: [], unrecorded: [],
        detail: `作業記録 ${session} の要件の承認を確かめられない（${status.error ?? '理由が分からない'}）。承認を取り直すまで、設計・審判へ進まない` });
      continue;
    }
    // まとめて確かめる頁に入れられそうな依頼（読めないまとまりも、まとまりの文書の行の差も、変更の記録の無い差も無い）。
    // 元の承認の人が同じ依頼が 2 件以上あれば、まとめて確かめる道を案内する（人の分け方は頁と同じ splitByApprover）。
    // 止める未決の有無は、ここでは見ない（まとまりごとの点検が要り、会話の終わりの点検を延ばすため。頁が理由つきで外す）。
    if (units.every(unit => !scopeNeedsRetake(unit)) && !(status.unrecorded ?? []).length) {
      confirmable.push({ session, approver: await scopeApproverOf(root, session), ids: units.flatMap(unit => [...(unit.changed ?? []), ...(unit.added ?? []), ...(unit.removed ?? [])]) });
    }
    for (const unit of units) {
      const changedIds = [...(unit.changed ?? []), ...(unit.added ?? []), ...(unit.removed ?? [])];
      const review = model ? scopeChangeReview(model, changedIds) : { needsReview: [], unrecorded: [] };
      errors.push({
        code: APPROVAL_SCOPE_ERROR_CODE, document: setRelative(unit.unit), line: null, id: null, session, unit: unit.unit,
        changed: unit.changed ?? [], added: unit.added ?? [], removed: unit.removed ?? [], needsReview: review.needsReview, unrecorded: review.unrecorded,
        detail: unit.error
          ? `作業記録 ${session} で承認したまとまり ${unit.unit} が読めない（${unit.error}）。要確認。${scopeNextStep(session, unit)}まで、設計・審判へ進まない`
          : `作業記録 ${session} で承認したまとまり ${unit.unit} が、承認の後に変わった（要確認）。変わった ID: ${list(unit.changed ?? [])}。足した ID: ${list(unit.added ?? [])}。消した ID: ${list(unit.removed ?? [])}。`
            + `${productDetail(unit)}下流の要確認: ${list(review.needsReview)}。変更の記録に触れた ID が書かれていない: ${list(review.unrecorded)}。${scopeNextStep(session, unit)}まで、設計・審判へ進まない`,
      });
    }
  }
  return { errors, notices, together: scopeTogetherNotice(confirmable) };
}

// 要確認のまとまりが、範囲の確かめでは済まず、作るものの決定の取り直しになるか（scopeNextStep の振り分けと同じ条件）。
function scopeNeedsRetake(unit) {
  const document = unit?.document;
  return Boolean(unit?.error) || Boolean(document && (document.changed.length || document.added.length || document.removed.length));
}

// まとめて確かめる道の命令（頁と記録）。案内の文と、頁・断りの次の手が同じ字面を使う。
export const SCOPE_TOGETHER_PAGE_COMMAND = `node tools/harness.mjs approval page --gate ${REQUIREMENT_SCOPE_GATE} --all --write`;
export const SCOPE_TOGETHER_CREATE_COMMAND = `node tools/harness.mjs approval create --gate ${REQUIREMENT_SCOPE_GATE} --all --via chat --quote "人の承認の言葉そのまま" --check 項目ID=ok（頁の項目ごとに繰り返す）`;
const TOGETHER_SHOWN = 5;

/** 元の承認の受領証に残る、承認した人の表示の名（本人確認ではない。受領証の provenance のとおり）。 */
export const scopeApproverName = receipt => cleanInline(String(receipt?.actor ?? '')) || '（名前の記録なし）';

// 作業記録の元の承認（作るものの決定）の受領証から、承認した人の表示の名を読む（読めなければ名前の記録なし）。
async function scopeApproverOf(root, session) {
  try { return scopeApproverName(JSON.parse(await readFile(pathInside(root, `work/approvals/${session}/product-intent.json`), 'utf8'))); }
  catch { return scopeApproverName(null); }
}

/**
 * 元の承認の人ごとに分け、まとめて確かめる組（人数の一番多い組。同じ数なら作業記録の名前が先の組）と、入れない物に分ける（純粋な関数）。
 * まとめて確かめる頁と、点検の知らせのまとめが、同じ組を選ぶのに使う。candidates は作業記録の名前の順。
 */
export function splitByApprover(candidates) {
  const groups = new Map();
  for (const candidate of candidates) groups.set(candidate.approver, [...(groups.get(candidate.approver) ?? []), candidate]);
  let chosen = null;
  for (const group of groups.values()) if (!chosen || group.length > chosen.length) chosen = group;
  const members = chosen ?? [];
  const approver = members[0]?.approver ?? null;
  const others = candidates.filter(candidate => candidate.approver !== approver);
  return { members, approver, others };
}

/**
 * まとめて確かめる頁に入れられそうな要確認の依頼が 2 件以上ある時の、まとめて確かめる道の案内（純粋な関数）。
 * 元の承認の人が分かれる時は、頁が選ぶ組（splitByApprover）だけを数える。その組が 1 件以下なら null（今の 1 件の道の案内だけにする）。
 * 組に入らない依頼は、まとめずに今までどおり依頼ごとの行で出る。summary は同じ差を 1 つにまとめた 1 行、line は次の手の文。
 * @param {{ session: string, ids: string[], approver?: string }[]} confirmable
 */
export function scopeTogetherNotice(confirmable) {
  if (!Array.isArray(confirmable)) return null;
  const { members } = splitByApprover(confirmable);
  if (members.length < 2) return null;
  const sessions = members.map(entry => entry.session);
  const ids = [...new Set(members.flatMap(entry => entry.ids))].sort(compareCodePoints);
  const named = `${sessions.slice(0, TOGETHER_SHOWN).join('、')}${sessions.length > TOGETHER_SHOWN ? ` ほか ${sessions.length - TOGETHER_SHOWN} 件` : ''}`;
  const changed = `${ids.slice(0, TOGETHER_SHOWN).join('、')}${ids.length > TOGETHER_SHOWN ? ` ほか ${ids.length - TOGETHER_SHOWN} 件` : ''}`;
  const summary = `承認済みの依頼 ${sessions.length} 件（${named}）が、承認の後の変更で要確認（変わった行: ${changed}）。1 枚の頁でまとめて確かめられる見込みなので、1 つにまとめて出す（決まっていない事が残る依頼などは、頁を作る時に外れ、別に確かめる）`;
  const line = `次の手（まとめて確かめる）: 要確認の依頼が ${sessions.length} 件あるので、依頼ごとに頁を作らず、${SCOPE_TOGETHER_PAGE_COMMAND} で 1 枚の頁を作って人に見せ、`
    + `人の 1 回の承認の言葉で ${SCOPE_TOGETHER_CREATE_COMMAND} と記録する（まとめて確かめられない依頼は、頁に理由と別に確かめる手が出る）。`;
  return { sessions, ids, summary, line };
}
