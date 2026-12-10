import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { cleanInline, optionList, pathInside, repoRelative, readJson, sha256, timestamp, writeJson, parseFrontmatter, exists } from "./shared.mjs";
import { policyHash } from "./policy.mjs";
import { assertAcceptanceCoverage } from "./acceptance.mjs";
import { readRequirementAcceptance } from "./requirement-acceptance.mjs";
export { acceptanceIds } from "./acceptance.mjs";

async function evidenceBytes(root, relativePath) {
  const path = pathInside(root, relativePath, "evidence");
  const details = await stat(path);
  if (!details.isFile() || !details.size) throw new Error(`Evidence must be a non-empty file: ${relativePath}`);
  const bytes = await readFile(path);
  if (!bytes.length) throw new Error(`Evidence must be a non-empty file: ${relativePath}`);
  return bytes;
}
export async function fileHash(root, relativePath) {
  return sha256(await evidenceBytes(root, relativePath));
}

// 要件の文書（text はその固定した bytes の文）の受入条件の ID と、結ぶ要求の文書の { パス: 読んだ bytes の sha256 }。
// 受入条件は、結ぶ文書の読んだ bytes そのものから読む（hash を取った物と読んだ物を分けない）。形 2 などは結ぶ文書が無く空。
async function requirementAcceptance(root, requirementPath, text) {
  const hashes = new Map();
  const read = async (path) => { const bytes = await readFile(pathInside(root, path, "requirement")); hashes.set(path, sha256(bytes)); return bytes.toString("utf8"); };
  const { definitions, documents } = await readRequirementAcceptance(root, requirementPath, { text, read });
  return { ids: definitions.map((entry) => entry.id), documents: Object.fromEntries(documents.map((path) => [path, hashes.get(path)])) };
}

// A seal establishes snapshot integrity, not identity. Independent CI/review authenticates the reviewer.
export async function sealEvidence(root, options) {
  if (!options.review || !options.session || !options.requirement) throw new Error("evidence seal requires --review, --session, and --requirement.");
  const reviewBytes = await evidenceBytes(root, options.review);
  const review = JSON.parse(reviewBytes.toString("utf8"));
  const sessionPath=pathInside(root,`work/sessions/${options.session}.md`);
  const sessionBytes=await exists(sessionPath)?await readFile(sessionPath):null;
  const epoch=sessionBytes?parseFrontmatter(sessionBytes.toString('utf8')).resume_epoch:undefined;
  if(epoch && review.sessionEpoch!==epoch) throw new Error('Independent review must name the resumed sessionEpoch.');
  if (!review || !review.reviewer || !["manual", "claude", "copilot", "codex"].includes(review.provider) || review.independent !== true) throw new Error("Review must identify an independent reviewer and provider.");
  if (!Array.isArray(review.acceptance) || !review.acceptance.length) throw new Error("Review needs acceptance-criterion results.");
  const requirementBytes = await evidenceBytes(root, options.requirement);
  const requirement = requirementBytes.toString("utf8");
  if (parseFrontmatter(requirement).status !== "accepted") throw new Error("Verification requires an accepted requirement, not a draft.");
  const { ids, documents } = await requirementAcceptance(root, options.requirement, requirement);
  assertAcceptanceCoverage(ids, review.acceptance);
  const files = new Set([options.review, options.requirement, ...Object.keys(documents), ...optionList(options.artifact)]);
  for (const ac of review.acceptance) {
    if (!["pass", "fail", "not-run"].includes(ac.status) || !Array.isArray(ac.evidence) || (ac.status === "pass" && !ac.evidence.length)) throw new Error(`Invalid acceptance evidence: ${ac.id}`);
    for (const path of ac.evidence) files.add(path);
  }
  const artifactHashes = {};
  // 結ぶ要求の文書も、受入条件を読んだ bytes の hash で固定する（後で書き換えると受領証が失効する）。
  const validatedHashes = { ...documents, [options.review]: sha256(reviewBytes), [options.requirement]: sha256(requirementBytes) };
  for (const path of files) artifactHashes[path] = validatedHashes[path] ?? await fileHash(root, path);
  const receipt = {
    schemaVersion: 1, sessionId: cleanInline(options.session), requirement: options.requirement,
    status: review.acceptance.every((ac) => ac.status === "pass") ? "pass" : "fail",
    reviewer: review.reviewer, provider: review.provider, independent: true,
    provenance: { type: "review-record", source: options.review, identityAuthenticated: false },
    acceptance: review.acceptance, artifactHashes, policyHash: await policyHash(root), createdAt: timestamp(),
    ...(epoch?{sessionEpoch:epoch}:{}),
  };
  const output = pathInside(root, options.output || `work/reviews/${receipt.sessionId}.receipt.json`);
  const canonical = repoRelative(root, output);
  if (!canonical.startsWith('work/') || !canonical.endsWith('.json') || /^(?:work\/(?:tasks|sessions|changes|approvals)\/)/.test(canonical)) throw new Error('Verification receipts must be evidence JSON under work/, not control/ledger files.');
  if ([...files].some(path => pathInside(root, path) === output)) throw new Error('Receipt cannot overwrite its input.');
  // The receipt binds parsed bytes, not a later unvalidated replacement.
  for (const [path, hash] of Object.entries(validatedHashes)) {
    if (await fileHash(root, path) !== hash) throw new Error(`Evidence input changed after validation: ${path}`);
  }
  if(sessionBytes && sha256(await readFile(sessionPath))!==sha256(sessionBytes)) throw new Error('Session changed during evidence sealing.');
  await writeJson(output, receipt);
  console.log(output);
  return receipt;
}

export async function validateReceipt(root, receiptPath, { sessionId, requirement, implementer } = {}) {
  const receipt = await readJson(pathInside(root, receiptPath));
  if (receipt.schemaVersion !== 1 || receipt.status !== "pass" || receipt.independent !== true || !receipt.reviewer || !["manual", "claude", "copilot", "codex"].includes(receipt.provider)) throw new Error("Passing independent-verification receipt with a known provider is required.");
  if (!Array.isArray(receipt.acceptance) || receipt.acceptance.some((ac) => !ac || ac.status !== "pass" || !Array.isArray(ac.evidence) || !ac.evidence.length) || new Set(receipt.acceptance.map((ac) => ac.id)).size !== receipt.acceptance.length) throw new Error("Duplicate, unevidenced, or non-passing acceptance criteria in verification.");
  if (sessionId && receipt.sessionId !== sessionId) throw new Error("Verification session mismatch.");
  if (requirement && receipt.requirement !== requirement) throw new Error("Verification requirement mismatch.");
  if (implementer && receipt.reviewer === implementer) throw new Error("Implementer cannot verify their own work.");
  if (receipt.policyHash !== await policyHash(root)) throw new Error("Verification policy hash is stale.");
  if (!Object.keys(receipt.artifactHashes ?? {}).length) throw new Error("Verification requires artifact hashes.");
  const requirementPath = requirement || receipt.requirement;
  if (!requirementPath || !receipt.artifactHashes[requirementPath]) throw new Error("Verification must bind the accepted requirement.");
  let requirementBytes;
  for (const [path, hash] of Object.entries(receipt.artifactHashes)) {
    const bytes = await evidenceBytes(root, path);
    if (sha256(bytes) !== hash) throw new Error(`Verified artifact changed: ${path}`);
    if (path === requirementPath) requirementBytes = bytes;
  }
  // Parse precisely the snapshot whose hash was checked above; never re-read
  // unbound contents for status or coverage decisions.
  const requirementText = requirementBytes.toString("utf8");
  if (parseFrontmatter(requirementText).status !== "accepted") throw new Error("Verification requires an accepted requirement.");
  // 形 3 のまとまりの文書なら、今まとまりに結ぶ要求の文書の受入条件も網羅に入れる。結ぶ文書は全部、受領証が固定した bytes と
  // 同じでなければならない（読んだ bytes の hash を受領証の値と比べる。封の後に足した・書き換えた要求の文書は止める）。
  const { ids, documents } = await requirementAcceptance(root, requirementPath, requirementText);
  for (const [path, hash] of Object.entries(documents)) {
    if (!receipt.artifactHashes[path]) throw new Error(`Verification must bind the linked requirement document: ${path}`);
    if (receipt.artifactHashes[path] !== hash) throw new Error(`Verified artifact changed: ${path}`);
  }
  assertAcceptanceCoverage(ids, receipt.acceptance);
  for (const ac of receipt.acceptance) for (const path of ac.evidence ?? []) if (!receipt.artifactHashes[path]) throw new Error(`Acceptance evidence is not hashed: ${path}`);
  return receipt;
}
