import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { exists, parseFrontmatter, pathInside, sha256 } from "./shared.mjs";

const sessionLabels = {
  Objective: "目的", "Verified current state": "確認済みの状態", Decisions: "判断記録",
  "Progress and evidence": "進捗と証拠", "Next actions": "次の作業",
  "Blockers and human gates": "停止理由と人の判断", Handoff: "引継ぎ",
};

// 記録（checkpoint）の項目名。新しい日本語の作業記録は日本語名で書き、旧形式の英語名も読める。
export const checkpointLabels = { summary: "要約", decision: "判断", evidence: "証拠", next: "次", blocker: "停止理由", task: "task" };

export function localizeNewSession(text) {
  return text.replace(/^## (.+)$/gm, (line, label) => sessionLabels[label] ? "## " + sessionLabels[label] : line);
}

// 見出しが日本語の作業記録か（新形式）。旧形式の英語の記録は英語のまま追記する。
export function japaneseSession(text) {
  return ("\n" + String(text).replaceAll("\r\n", "\n")).includes("\n## " + sessionLabels["Verified current state"] + "\n");
}

function sectionMarker(text, heading) {
  // Preserve an existing record's language and support legacy English readers.
  const candidates = [heading, sessionLabels[heading]].filter(Boolean).map(h => "\n## " + h + "\n");
  return candidates.find(marker => text.includes(marker)) || candidates[0];
}

export function sectionBody(text, heading) {
  const normalized = text.replaceAll("\r\n", "\n");
  const marker = sectionMarker(normalized, heading);
  const start = normalized.indexOf(marker);
  if (start < 0) return "";
  const bodyStart = start + marker.length;
  const end = normalized.indexOf("\n## ", bodyStart);
  return normalized.slice(bodyStart, end < 0 ? undefined : end).trim();
}

export function replaceSection(text, heading, body) {
  const normalized = text.replaceAll("\r\n", "\n");
  const marker = sectionMarker(normalized, heading);
  const start = normalized.indexOf(marker);
  if (start < 0) return normalized + marker + "\n" + body.trim() + "\n";
  const end = normalized.indexOf("\n## ", start + marker.length);
  return normalized.slice(0, start) + marker + "\n" + body.trim() + "\n" + (end < 0 ? "" : normalized.slice(end));
}

function oneLine(text) {
  return text.replace(/^\s*[-*]\s+/gm, "").replace(/\s+/g, " ").trim();
}

export function currentCheckpoint(text) {
  const blocks = [...text.replaceAll("\r\n", "\n").matchAll(/^## (?:Checkpoint|記録) [^\n]+\n([\s\S]*?)(?=^## |$(?![\s\S]))/gm)];
  const latest = blocks.at(-1)?.[1] || "";
  const value = (key, body = latest) => body.match(new RegExp("^- (?:" + key + "|" + checkpointLabels[key] + "): (.*)$", "m"))?.[1];
  // Legacy writers appended optional blockers without refreshing the initial section.
  // Omission/blank is not clearance; an explicit "none" is retained like any other value.
  const blocker = blocks.map(block => value("blocker", block[1])).findLast(value => value?.trim());
  return {
    current: value("summary") || oneLine(sectionBody(text, "Verified current state")) || "not recorded",
    next: value("next") || oneLine(sectionBody(text, "Next actions")) || "not recorded",
    blocker: blocker || oneLine(sectionBody(text, "Blockers and human gates")) || "not recorded",
  };
}

export async function sessionRecords(root, { filterProduct = true } = {}) {
  const directory = pathInside(root, "work/sessions");
  if (!(await exists(directory))) return [];
  const result = [];
  for (const name of (await readdir(directory)).filter(n => n.endsWith(".md") && n.toLowerCase() !== "readme.md")) {
    const path = pathInside(root, join("work/sessions", name));
    const text = await readFile(path, "utf8");
    const fields = parseFrontmatter(text);
    if (fields.id) result.push({ ...fields, path, text, revision: sha256(text), ...currentCheckpoint(text) });
  }
  const productPath = pathInside(root, "product.config.json");
  const initializedAt = filterProduct && await exists(productPath) ? JSON.parse(await readFile(productPath, "utf8")).initializedAt : null;
  return result.filter(item => !(initializedAt && item.intent === "improve-harness" && (item.updated || "") < initializedAt))
    .sort((a, b) => (b.updated || "").localeCompare(a.updated || "") || a.id.localeCompare(b.id));
}

export async function findSession(root, id, options = {}) {
  if (!id || typeof id !== "string") throw new Error("Specify a session id.");
  const records = await sessionRecords(root, options);
  const exact = records.filter(s => s.id === id);
  const matches = exact.length ? exact : records.filter(s => s.id.startsWith(id));
  if (matches.length !== 1) throw new Error("Session not found or ambiguous: " + id);
  return matches[0];
}
