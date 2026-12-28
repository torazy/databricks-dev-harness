// 確かめた日を持つ文書・台帳・知見の、見直しの期日を調べる。読むだけで、何も書かず、外へ接続しない。
// 期日を過ぎた物は「知らせ」で、検査の合否にも終了コードにも数えない（確かめ直すのは人と、ハーネスの更新）。
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { STALE_AFTER_DAYS } from "./official-skills.mjs";

// 見直しの日を書いていない文書・台帳は、確かめた日からこの日数で期日にする。
export const DEFAULT_REVIEW_DAYS = 90;
// 文書の日付の行は、先頭のこの行数の中だけを読む（本文の中の日付を拾わない）。
const HEAD_LINES = 12;
const DOCUMENT_DIRS = ["docs/product/standards", "docs/harness/operations", "docs/harness/design"];
const KNOWLEDGE_DIRS = ["docs/harness/knowledge", "docs/product/knowledge"];
const LEDGERS = [
  { path: "harness/toolchain.lock.json", field: "verifiedAt", days: DEFAULT_REVIEW_DAYS },
  { path: "harness/workloads.json", field: "verifiedAt", days: DEFAULT_REVIEW_DAYS },
  { path: "vendor/databricks-skills.lock.json", field: "retrievedAt", days: DEFAULT_REVIEW_DAYS },
  { path: "harness/databricks-official-skills.json", field: "checkedAt", days: STALE_AFTER_DAYS },
];
const DAY_MS = 86_400_000;

export function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}
const toTime = (date) => Date.parse(`${date}T00:00:00Z`);
const addDays = (date, days) => new Date(toTime(date) + days * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.floor((toTime(to) - toTime(from)) / DAY_MS);

function entry(path, kind, checkedAt, reviewAfter, today) {
  const overdueDays = Math.max(0, daysBetween(reviewAfter, today));
  return { path, kind, checkedAt, reviewAfter, overdueDays, state: overdueDays > 0 ? "overdue" : "current" };
}
const unreadable = (path, kind, checkedAt = null, reviewAfter = null) => ({ path, kind, checkedAt, reviewAfter, overdueDays: 0, state: "unreadable" });

async function readText(path) {
  try { return await readFile(path, "utf8"); } catch { return null; }
}
async function markdownFiles(root, directory) {
  try {
    const entries = await readdir(join(root, directory), { withFileTypes: true });
    return entries.filter((item) => item.isFile() && item.name.endsWith(".md")).map((item) => `${directory}/${item.name}`).sort();
  } catch { return []; }
}

// 先頭の行から「最終確認: 日付」「次の見直し: 日付」「確認日: 日付」を拾う。1 行に 2 つ並ぶ形、後ろに文が続く形も読む。
// 戻り値は { checked, review, malformed }。日付の行が無ければ null。
export function documentDates(text) {
  const head = String(text).split(/\r?\n/).slice(0, HEAD_LINES).join("\n");
  const found = { checked: null, review: null, malformed: false };
  let any = false;
  for (const match of head.matchAll(/(最終確認|次の見直し|確認日)[:：][ \t]*([^\s。、，,（(）)]*)/g)) {
    any = true;
    const key = match[1] === "次の見直し" ? "review" : "checked";
    if (!validDate(match[2])) found.malformed = true;
    else if (found[key] === null) found[key] = match[2];
  }
  return any ? found : null;
}

function frontmatter(text) {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(String(text));
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (pair) fields[pair[1]] = pair[2].trim().replace(/^["']|["']$/g, "");
  }
  return fields;
}

// 項目ごとに { path, kind, checkedAt, reviewAfter, overdueDays, state } を返す。
// state: "current"（期日の内）・"overdue"（期日を過ぎた）・"unreadable"（日付が形に合わない・台帳が読めない）。
// 無いファイルは飛ばす。例外では止めない（today の形が違う時だけ投げる）。
export async function collectFreshness(root, { today = new Date().toISOString().slice(0, 10) } = {}) {
  if (!validDate(today)) throw new Error(`today は YYYY-MM-DD で指定する: ${today}`);
  const items = [];

  for (const directory of DOCUMENT_DIRS) {
    for (const path of await markdownFiles(root, directory)) {
      const text = await readText(join(root, path));
      if (text === null) continue;
      const dates = documentDates(text);
      if (!dates) continue;
      const reviewAfter = dates.review ?? (dates.checked ? addDays(dates.checked, DEFAULT_REVIEW_DAYS) : null);
      if (dates.malformed || !reviewAfter) items.push(unreadable(path, "document", dates.checked, dates.review));
      else items.push(entry(path, "document", dates.checked, reviewAfter, today));
    }
  }

  for (const ledger of LEDGERS) {
    const text = await readText(join(root, ledger.path));
    if (text === null) continue;
    let value;
    let parsed = true;
    try { value = JSON.parse(text)?.[ledger.field]; } catch { parsed = false; }
    // 日付の欄そのものが無い台帳は、日付の行が無い文書と同じく対象外にする。
    if (parsed && (value === undefined || value === null)) continue;
    if (!validDate(value)) items.push(unreadable(ledger.path, "ledger"));
    else items.push(entry(ledger.path, "ledger", value, addDays(value, ledger.days), today));
  }

  for (const directory of KNOWLEDGE_DIRS) {
    for (const path of await markdownFiles(root, directory)) {
      if (path.endsWith("/INDEX.md")) continue;
      const text = await readText(join(root, path));
      if (text === null) continue;
      const fields = frontmatter(text);
      if (!fields || fields.status !== "current" || !fields.review_after || fields.review_after === "none") continue;
      const verified = String(fields.verified_at ?? "").slice(0, 10);
      const checkedAt = validDate(verified) ? verified : null;
      if (!validDate(fields.review_after)) items.push(unreadable(path, "knowledge", checkedAt));
      else items.push(entry(path, "knowledge", checkedAt, fields.review_after, today));
    }
  }
  return items;
}

export const FRESHNESS_COMMAND = "node tools/harness.mjs freshness";
const GUIDE_HEAD = "公式の文書で確かめ直してから使う。";
// 案件の持ち物（ハーネスを更新しても置き換わらない物）の置き場。
const PROJECT_OWNED_PREFIX = "docs/product/";
export const GUIDE_HARNESS = "docs/harness/・harness/・vendor/ の物はハーネスが配る物で、ハーネスの更新で置き換わる。最新の版でも期日を過ぎている物は、公式の文書で確かめ直してから使う。";
export const GUIDE_PRODUCT = "docs/product/ の物（標準の文書・案件の知見）は案件の持ち物で、ハーネスの更新では置き換わらない。公式の文書で確かめ直し、ハーネスの新しい版の標準の文書と見比べて直す。";

const projectOwned = (item) => item.path.startsWith(PROJECT_OWNED_PREFIX);

// 過ぎた物・読めない物の中にある物に当たる案内だけを並べる。
export function freshnessGuide(flagged) {
  const parts = [GUIDE_HEAD];
  if (flagged.some((item) => !projectOwned(item))) parts.push(GUIDE_HARNESS);
  if (flagged.some(projectOwned)) parts.push(GUIDE_PRODUCT);
  return parts.join("");
}

// コマンド freshness。期日を過ぎた物があっても終了 0（知らせるだけ）。引数の誤りは呼び出し側で終了 1 になる（投げる）。
export async function freshnessCommand(root, options = {}) {
  if (options.today !== undefined && !validDate(options.today)) throw new Error("freshness の --today は YYYY-MM-DD で指定する。");
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const items = await collectFreshness(root, { today });
  const overdue = items.filter((item) => item.state === "overdue");
  const broken = items.filter((item) => item.state === "unreadable");
  if (options.json) return { exitCode: 0, stdout: JSON.stringify({ today, checked: items.length, overdue, unreadable: broken }, null, 2) };
  const lines = [];
  for (const item of overdue) lines.push(`期日を過ぎた: ${item.path}（確認 ${item.checkedAt ?? "不明"}、期日 ${item.reviewAfter}、${item.overdueDays} 日過ぎた）`);
  for (const item of broken) lines.push(`日付を読めない: ${item.path}（YYYY-MM-DD で書く）`);
  if (!lines.length) lines.push(`見直しの期日を過ぎた物はありません（${today} の時点、${items.length} 件を確かめた）。`);
  else lines.push(`${today} の時点で、期日を過ぎた物 ${overdue.length} 件、日付を読めない物 ${broken.length} 件。${freshnessGuide([...overdue, ...broken])}`);
  return { exitCode: 0, stdout: lines.join("\n") };
}

// doctor の知らせの文。期日の内なら null。
export async function freshnessNotice(root, { today } = {}) {
  const items = await collectFreshness(root, today === undefined ? {} : { today });
  const flagged = items.filter((item) => item.state !== "current");
  if (!flagged.length) return null;
  const overdue = flagged.filter((item) => item.state === "overdue").length;
  const head = flagged.slice(0, 3).map((item) => item.path).join("、");
  const product = flagged.filter(projectOwned).length;
  const owned = product ? `うち ${PROJECT_OWNED_PREFIX} の物 ${product} 件。` : "";
  return `見直しの期日を過ぎた文書・台帳・知見が ${overdue} 件、日付を読めない物が ${flagged.length - overdue} 件あります（${owned}${head}${flagged.length > 3 ? " ほか" : ""}）。`
    + `${freshnessGuide(flagged)}一覧: ${FRESHNESS_COMMAND}`;
}
