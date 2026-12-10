import { readFile } from 'node:fs/promises';
import { pathInside, repoRelative, parseFrontmatter, sha256, optionList, readJson, writeJson, assertNoSecrets, exists, withFileLock } from './shared.mjs';
import { fileHash } from './evidence.mjs';
import { taskAcceptanceIds } from './acceptance.mjs';
import { readRequirementAcceptance } from './requirement-acceptance.mjs';
import { policyHash } from './policy.mjs';
import { findSession } from './session-state.mjs';
import { sessionDesignSet } from './session-designs.mjs';
import { readVerdict, verdictFile, verdictAcStatus, verdictOutsideMainline, approvedVerdictContract, approvalFile, contractDrift, taskVerdictDigest } from './verdict.mjs';

// review JSON と受領証の版。1: 審判の記録のキーの値はファイル全体の sha256。2: その task の AC の部分の digest（`task-verdict:<sha256>`）。
// 新しく作るものは 2。1 は古い受領証の互換のために受け入れる。
const REVIEW_SCHEMA_VERSION = 2;
const ACCEPTED_SCHEMA_VERSIONS = [1, 2];
const TASK_VERDICT_PREFIX = 'task-verdict:';

// done_when に書かれた受入条件 ID の抽出は acceptance.mjs の taskAcceptanceIds。形 3 でない要件では mentionedAcceptanceIds
// （verdict.mjs の AC_PATTERN と同じ形）と同じで、形 3 の要件では `AC-` で始まる語だけ。

// この task の done_when の受入 ID。要件を読めない時は形 3 と分からないので mentionedAcceptanceIds と同じ（読めないことは他の検査が断る）。
async function doneWhenAcceptanceIds(root, task) {
  let text = null;
  try { text = await readFile(pathInside(root, task.requirement), 'utf8'); } catch { text = null; }
  return taskAcceptanceIds(task.done_when, text);
}

// 審判の記録から、この task の結合の値（`task-verdict:<digest>`）を作る。記録が無ければ null（v2 の受領証は失効する）。
async function taskVerdictBinding(root, task, verdict) {
  return verdict ? TASK_VERDICT_PREFIX + taskVerdictDigest(verdict, await doneWhenAcceptanceIds(root, task)) : null;
}

// 受領証が path に結んだ値と比べる、今の値。v2 の審判の記録のキーだけ task 単位の digest、それ以外（v1・他のキー）はファイル全体の sha256。
async function currentBinding(root, task, review, path) {
  if (review.schemaVersion === 2 && path === verdictFile(task.session)) return taskVerdictBinding(root, task, await readVerdict(root, task.session));
  return fileHash(root, path);
}

function designSection(content, title) {
  if (typeof title !== 'string' || !title.trim()) throw new Error('Task proof requires an exact design heading.');
  const lines = content.replaceAll('\r\n', '\n').split('\n');
  let start = -1, level = 0, end = lines.length, matches = 0, fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:```|~~~)/.test(lines[i])) { fenced = !fenced; continue; }
    if (fenced) continue;
    const match = lines[i].match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (!match) continue;
    if (start >= 0 && end === lines.length && match[1].length <= level) end = i;
    if (match[2] === title) { matches++; if (start < 0) { start = i; level = match[1].length; } }
  }
  if (matches !== 1) throw new Error('Design heading missing or ambiguous: ' + title);
  return lines.slice(start, end).join('\n').trim();
}
/** task の作業記録が設計の文書の組（designs:）を持つ新しい形か。 */
export async function taskUsesDesignSet(root, task) {
  return sessionDesignSet(await findSession(root, task.session)).perId;
}
// 新しい形の task の設計の固定: 見出しの節の代わりに、task の機能の文書（architecture:）の全体の hash を固定する。
// recorded を渡すと文書を読まず、受領証の scope.design をそのまま使う（終わった task の確かめ直しと依存の再検証。design: false）。
async function wholeDesign(root, task, recorded) {
  if (recorded === undefined) return [{ path: task.architecture, sha256: await fileHash(root, task.architecture) }];
  if (!Array.isArray(recorded) || recorded.length !== 1 || recorded[0]?.path !== task.architecture || typeof recorded[0]?.sha256 !== 'string' || Object.keys(recorded[0]).length !== 2) throw new Error('Task proof requires the recorded design document hash.');
  return [{ path: recorded[0].path, sha256: recorded[0].sha256 }];
}
// recordedBodies を渡すと設計書を読まず、その本文（受領証の scope.design の body）を各見出しの本文として使う（依存の再検証だけ）。
// perId（作業記録が designs: の組を持つ）では見出しを使わず、機能の文書の全体の hash を固定する（recordedDesign は受領証の scope.design）。
async function scope(root, task, headings, recordedBodies, { perId = false, recordedDesign } = {}) {
  const requirement = await readFile(pathInside(root, task.requirement), 'utf8');
  if (parseFrontmatter(requirement).status !== 'accepted') throw new Error('Task proof requires accepted requirements.');
  const { definitions } = await readRequirementAcceptance(root, task.requirement, { text: requirement });
  const mentioned = taskAcceptanceIds(task.done_when, requirement);
  if (!mentioned.length || mentioned.some(id => !definitions.some(d => d.id === id))) throw new Error('done_when must name the exact existing acceptance IDs for this task.');
  if (perId && headings !== undefined && (!Array.isArray(headings) || headings.length)) throw new Error('設計の文書の組（designs:）を持つ作業記録の task は、設計書の見出し（--design-heading）を使いません。機能の文書の全体を固定します。');
  if (!perId && (!Array.isArray(headings) || !headings.length || headings.length > 20 || new Set(headings).size !== headings.length)) throw new Error('Exact distinct design headings required.');
  if (!perId && recordedBodies !== undefined && (!Array.isArray(recordedBodies) || recordedBodies.length !== headings.length || headings.some(h => typeof h !== 'string' || !h.trim()) || recordedBodies.some(b => typeof b !== 'string' || !b.trim()))) throw new Error('Task proof requires exact recorded design sections.');
  const architecture = !perId && recordedBodies === undefined ? await readFile(pathInside(root, task.architecture), 'utf8') : null;
  return { taskId: task.id, sessionId: task.session, title: task.title, doneWhen: task.done_when,
    integrationContract: task.integration_contract || 'none',
    ...(task.integration_release&&task.integration_release!=='none'?{integrationRelease:task.integration_release}:{}),
    ...(task.integration_environment&&task.integration_environment!=='none'?{integrationEnvironment:task.integration_environment}:{}),
    requirement: task.requirement, architecture: task.architecture,
    acceptance: definitions.filter(d => mentioned.includes(d.id)),
    design: perId ? await wholeDesign(root, task, recordedDesign) : headings.map((heading, index) => ({ heading, body: recordedBodies === undefined ? designSection(architecture, heading) : recordedBodies[index] })) };
}
export async function taskReviewContext(root, task, options) {
  const perId = await taskUsesDesignSet(root, task);
  const snapshot = await scope(root, task, optionList(options.design_heading), undefined, { perId });
  // 審判（verdict）の記録がある session では、その記録を自動で結ぶ。値はファイル全体の sha256 ではなく、この task の done_when の AC の部分
  // （checks と result 全部、要件の sha256）の digest `task-verdict:<sha256>`。seal の後に verdict run がこの task の AC の result を
  // 書き換えると受領証が失効する。他の task の AC の result・updatedAt・整形の変化では失効しない。
  const verdictPath = verdictFile(task.session);
  const verdict = await exists(pathInside(root, verdictPath, 'verdict')) ? await readVerdict(root, task.session) : null;
  const verdictBound = verdict ? [verdictPath] : [];
  const artifacts = [...new Set([...optionList(options.artifact), ...(task.integration_contract && task.integration_contract !== 'none' ? [task.integration_contract] : []), ...verdictBound])];
  if (!artifacts.length || artifacts.length > 100 || new Set(artifacts).size !== artifacts.length) throw new Error('Task implementation/test evidence artifacts required.');
  const artifactHashes = {};
  for (const path of artifacts) artifactHashes[path] = verdict && path === verdictPath ? await taskVerdictBinding(root, task, verdict) : await fileHash(root, path);
  return { kind: 'task-review', schemaVersion: REVIEW_SCHEMA_VERSION, scope: snapshot, scopeHash: sha256(JSON.stringify(snapshot)),
    artifactHashes, policyHash: await policyHash(root), status: 'not-run', independent: false,
    reviewer: '', provider: '', reviewerContext: '', implementationContext: task.session,
    ...(options.verification_session?{verificationSession:options.verification_session}:{}),
    results: snapshot.acceptance.map(ac => ({ id: ac.id, status: 'not-run', evidence: [] })) };
}
// schemaVersion は 1 と 2 を受け入れる。hashes: true の artifactHashes の比較は、v2 の審判の記録のキーだけ今の記録から計算した task 単位の digest、
// それ以外（v1 と他のキー）はファイル全体の sha256 と比べる（失効の文言はどちらも `Task artifact changed: <path>`）。
// hashes: false は依存の再検証（審判のある session）用。policyHash と artifactHashes の値の一致だけを見ない。それ以外の検査と順序は同じ。
// design: false も依存の再検証用。設計書を読まず、受領証の scope.design（見出しと本文）をそのまま今の scope に使う。
// 設計書以外の scope（taskId・sessionId・title・doneWhen・統合契約の欄・要件と設計書の path・受入条件の本文）と scopeHash は比べ続ける。
async function validate(root, task, review, implementer, { hashes = true, design = true } = {}) {
  if (!['task-review', 'task-receipt'].includes(review.kind) || !ACCEPTED_SCHEMA_VERSIONS.includes(review.schemaVersion) || review.status !== 'pass' || review.independent !== true) throw new Error('Passing independent task review required.');
  if (!['manual', 'claude', 'copilot', 'codex'].includes(review.provider) || !review.reviewer?.trim() || review.reviewer === implementer) throw new Error('Independent task reviewer required.');
  if (!review.reviewerContext?.trim() || review.implementationContext !== task.session || review.reviewerContext === review.implementationContext) throw new Error('Separate reviewer context required.');
  if(review.verificationSession!==undefined && (typeof review.verificationSession!=='string'||!review.verificationSession.trim()||review.verificationSession===review.reviewerContext))throw new Error('Separate verification/reviewer context required.');
  const recorded = Array.isArray(review.scope?.design) ? review.scope.design : undefined;
  const perId = await taskUsesDesignSet(root, task);
  const current = perId
    ? await scope(root, task, [], undefined, { perId, recordedDesign: design ? undefined : recorded })
    : await scope(root, task, recorded?.map(d => d?.heading), design ? undefined : (recorded?.map(d => d?.body) ?? []));
  if (JSON.stringify(current) !== JSON.stringify(review.scope) || sha256(JSON.stringify(current)) !== review.scopeHash) throw new Error('Task review scope is stale or belongs to another task.');
  if (hashes && review.policyHash !== await policyHash(root)) throw new Error('Task verification policy is stale.');
  if (!review.artifactHashes || !Object.keys(review.artifactHashes).length) throw new Error('Task artifacts required.');
  if (hashes) for (const [path, hash] of Object.entries(review.artifactHashes)) if (await currentBinding(root, task, review, path) !== hash) throw new Error('Task artifact changed: ' + path);
  const ids = current.acceptance.map(ac => ac.id);
  if (!Array.isArray(review.results) || review.results.length !== ids.length || new Set(review.results.map(r => r.id)).size !== ids.length) throw new Error('Exact task criteria coverage required.');
  for (const result of review.results) if (!ids.includes(result.id) || result.status !== 'pass' || !Array.isArray(result.evidence) || !result.evidence.length || result.evidence.some(path => !review.artifactHashes[path])) throw new Error('Unevidenced/nonpassing task criterion.');
  return review;
}
export async function sealTaskEvidence(root, task, options, implementer, recheck = async()=>{}) {
  const input = await readFile(pathInside(root, options.review), 'utf8');
  assertNoSecrets(input);
  const review = await validate(root, task, JSON.parse(input), implementer);
  if((review.verificationSession||task.session)!==(options.verification_session||task.session))throw new Error('Review verification session mismatch.');
  if (sha256(await readFile(pathInside(root, options.review), 'utf8')) !== sha256(input)) throw new Error('Task review changed during validation.');
  const receipt = { ...review, kind: 'task-receipt', created: new Date().toISOString(),
    reviewPath: options.review, reviewHash: sha256(input), identityAuthenticated: false };
  const output = options.output || `work/reviews/${task.id}.task-receipt.json`;
  const target = pathInside(root, output), canonical = repoRelative(root, target);
  if (!canonical.startsWith('work/reviews/') || !canonical.endsWith('.json')) throw new Error('Task receipts must be JSON files under work/reviews/.');
  if ([...Object.keys(review.artifactHashes), options.review].some(p => pathInside(root, p) === target)) throw new Error('Receipt cannot overwrite its own input.');
  await withFileLock(target, async () => {
    if (await exists(target)) throw new Error('Task receipt already exists. Preserve it and specify a new --output for re-verification.');
    await recheck();
    await writeJson(target, receipt);
  });
  return { path: output, receipt };
}
/**
 * 審判（verdict）の順序の検査。work/verdict/<task.session>.json が存在する時だけ要求する:
 * (0) verdict-contract が approved（人が検査の十分さを承認済み）で、承認で固定したファイルが承認後に変わっていない、
 * (a) verdict の requirementSha256 が今の要件と一致、(b) done_when の AC の項目（manual だけの項目を除く）が全部 pass（本線の外 = result.cwd ありの pass は数えない）、
 * (c) 受領証の artifactHashes の verdict JSON のキーに今の値が結ばれている。値は、v2 の task-receipt なら今の記録から計算した
 * この task の AC の部分の digest（`task-verdict:<sha256>`）、v1 の task-receipt と session 全体の receipt（kind が task-receipt でない）
 * ならファイル全体の sha256。検査コマンドは再実行しない（読み取りだけ）。
 * verdict が無ければ null を返し、従来どおり受領証だけで done にできる。
 */
export async function validateTaskVerdict(root, task, receipt) {
  const verdict = await verdictJudgement(root, task);
  if (!verdict) return null;
  const path = verdictFile(task.session);
  const expected = receipt.kind === 'task-receipt' && receipt.schemaVersion === 2 ? await taskVerdictBinding(root, task, verdict) : await fileHash(root, path);
  if (!receipt.artifactHashes?.[path] || receipt.artifactHashes[path] !== expected) throw new Error('Independent receipt must bind the current verdict: ' + path);
  return verdict;
}
// validateTaskVerdict の (0)(a)(b)。受領証への結合 (c) は見ない。verdict が無ければ null。
async function verdictJudgement(root, task) {
  const verdict = await readVerdict(root, task.session);
  if (!verdict) return null;
  const path = verdictFile(task.session);
  if (!(await approvedVerdictContract(root, task.session))) throw new Error('Verdict contract must be approved before task completion: ' + approvalFile(task.session));
  if (verdict.requirementSha256 !== await fileHash(root, task.requirement)) throw new Error('Verdict is stale: requirement changed after verdict init. Rerun verdict init --reset after verdict revise: ' + path);
  const drift = await contractDrift(root, task.session);
  if (drift.length) throw new Error('Verdict contract drift: approved files changed after approval (' + drift.join(', ') + '). Rerun verdict revise: ' + approvalFile(task.session));
  const ids = await doneWhenAcceptanceIds(root, task);
  if (!ids.length) throw new Error('done_when must name acceptance IDs so the verdict can judge this task: ' + task.id);
  const status = verdictAcStatus(verdict, ids);
  // 本線の外（verdict run --cwd）で出た pass は数えない。理由文で見分けられるようにする。
  const outside = verdictOutsideMainline(verdict, ids);
  const outsideText = outside.length ? '; 本線の外で出た pass（本線で未確認）: ' + outside.map(entry => entry.ac + ' (cwd ' + entry.cwd + ')').join(', ') + '。本線で verdict run --session ' + task.session + ' --task ' + task.id + ' を回し直してください' : '';
  if (!status.ok) throw new Error('Verdict must pass every task criterion before done (missing: ' + (status.missing.join(', ') || 'none') + '; not passed: ' + (status.notPassed.join(', ') || 'none') + outsideText + '): ' + path);
  return verdict;
}
export async function validateTaskReceipt(root, task, path, implementer, { hashes = true, design = true } = {}) {
  const receipt = await readJson(pathInside(root, path));
  if (receipt.kind !== 'task-receipt') throw new Error('Task receipt required.');
  await validate(root, task, receipt, implementer, { hashes, design });
  if (await fileHash(root, receipt.reviewPath) !== receipt.reviewHash) throw new Error('Independent task review changed.');
  return receipt;
}

/** 依存先の session に審判の記録（work/verdict/<session>.json）があるか。依存の再検証を validateDependencyFreshness に切り替える条件。 */
export async function sessionHasVerdict(root, session) {
  return exists(pathInside(root, verdictFile(session), 'verdict'));
}

/**
 * 審判のある session での、依存先（done 済み）の受領証の再検証。呼び出し側（tasks.mjs の validateDependencyFreshness）が
 * 依存先の状態・session・受領証の種類を確かめた後に呼ぶ。見るもの: 受領証が kind: task-receipt・pass・独立・reviewer ≠ implementer・
 * 別の context・scope が今の task と一致（taskId・sessionId・title・done_when・統合契約の欄・要件と設計書の path・受入条件の本文が不変、
 * scopeHash が受領証の scope と一致）・review ファイルが変わっていない、evidence の各 path が artifactHashes のキーにある、
 * 依存先の AC が今の verdict で全 pass（承認・要件・drift を含む）。
 * 見ないもの: 成果物の byte 一致（artifactHashes の値）・verdict JSON の結合の値（v1 の sha256・v2 の task 単位の digest）・policyHash（「変わっていない」は「今も動く」を言わない。審判の pass がその根拠）、
 * 設計書の見出し・本文（設計書は読まず、受領証の scope.design をそのまま使う。後の task が設計書を足すのは普通。根拠は審判の今の pass）。
 * 依存先自身の done の検査（validateTaskCompletion）・seal・reverify は今どおり設計書の本文を比べる。
 */
export async function validateDependencyReceipt(root, task, implementer) {
  const receipt = await validateTaskReceipt(root, task, task.verifier_evidence, implementer, { hashes: false, design: false });
  for (const evidence of task.evidence) if (!Object.hasOwn(receipt.artifactHashes, evidence)) throw new Error('Task evidence must be included in the independent receipt: ' + evidence);
  if (!(await verdictJudgement(root, task))) throw new Error('Dependency verdict is missing: ' + verdictFile(task.session));
  return receipt;
}
