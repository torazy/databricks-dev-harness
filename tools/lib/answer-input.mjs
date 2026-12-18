// 依頼の記録のフォルダー（docs/product/intake/<依頼>/）に置いた JSON のファイルを読む所（整理した骨子 intake brief outline --file と、
// 人の答えのファイル intake brief set --file・intake answer --file が同じ読み方を使う）と、答えのファイルの形（rows）の検査。
// 人の答えの文をコマンドの行に載せないための入口（行に書くのは依頼の ID とパスだけ）。台帳は読まない・書かない。
import { lstat, readFile, realpath, stat, unlink } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { assertNoSecrets, cleanInline, pathInside, repoRelative, sha256 } from "./shared.mjs";

export const ANSWER_FILE_MAX_BYTES = 64 * 1024;
export const ANSWER_ROWS_MAX = 40;
export const ANSWER_FILE_EXAMPLE = "docs/product/intake/<依頼>/answers.json";
// JSON として読めない時に添える文（人の言葉の中の \ と " の書き方）。
export const ANSWER_JSON_HINT = "人の言葉の中の \\ と \" は、JSON の決まりで \\\\・\\\" と書きます";

/**
 * 依頼の記録のフォルダーの JSON のファイルを読む。断る時は refuse(理由) が作る Error を投げる（文の形は呼ぶ側が決める）。
 * - 場所: 依頼の記録のフォルダーの下の .json。intake.json は不可。direct が true の時は直下だけ（下の階のフォルダーの中は断る）。
 * - noLinks が true の時は、symlink・junction を断る（ファイルそのものと、実体の親が依頼のフォルダーでない時）。
 * - reserved: 指定できないファイル（根からの相対パス → 理由の文。大文字と小文字を区別せずに比べる）。
 * - 大きさは maxBytes まで。先頭の BOM は外す。本文に秘密の検査（assertNoSecrets）を当てる。
 * @returns {Promise<{ filePath: string, relativePath: string, text: string, parsed: unknown, sha256: string }>} sha256 は読んだバイト列の物
 */
export async function readIntakeJsonFile(root, file, { intakeId, label, pathLabel, refuse, direct = false, noLinks = false, reserved = {}, maxBytes = ANSWER_FILE_MAX_BYTES, sizeHint = "", jsonHint = "" }) {
  const directory = `docs/product/intake/${intakeId}/`;
  const filePath = pathInside(root, file, pathLabel);
  const relativePath = repoRelative(root, filePath);
  const shown = cleanInline(relativePath).slice(0, 200);
  if (!relativePath.startsWith(directory) || extname(relativePath).toLowerCase() !== ".json") {
    throw refuse(`${label}は、依頼の記録のフォルダー（${directory}）の${direct ? "直下" : "下"}の .json に書きます（指定: ${shown}）`);
  }
  if (direct && relativePath.slice(directory.length).includes("/")) throw refuse(`${label}は、依頼の記録のフォルダー（${directory}）の直下の .json に書きます（下の階のフォルダーの中は読みません。指定: ${shown}）`);
  if (basename(relativePath).toLowerCase() === "intake.json") throw refuse("依頼の記録（intake.json）そのものは指定できません（道具が書くファイルです）");
  for (const [path, reason] of Object.entries(reserved)) {
    if (typeof path === "string" && path && path.toLowerCase() === relativePath.toLowerCase()) throw refuse(reason);
  }
  let details;
  try { details = await (noLinks ? lstat(filePath) : stat(filePath)); } catch { throw refuse(`ファイルが見つかりません（${relativePath}）`); }
  if (noLinks) {
    if (details.isSymbolicLink()) throw refuse(`symlink・junction は読みません（${relativePath}）。${label}そのものを依頼の記録のフォルダーに書いてください`);
    let parent, expected;
    try { parent = await realpath(dirname(filePath)); expected = join(await realpath(root), directory); } catch { throw refuse(`ファイルが見つかりません（${relativePath}）`); }
    const fold = (value) => value.replace(/[\\/]+$/u, "").replace(/\\/gu, "/").toLowerCase();
    if (fold(parent) !== fold(expected)) throw refuse(`symlink・junction は読みません（依頼の記録のフォルダー ${directory} の実体が別の場所です）`);
  }
  if (!details.isFile()) throw refuse(`ファイルではありません（${relativePath}）`);
  if (details.size > maxBytes) throw refuse(`ファイルが大きすぎます（${details.size} バイト。上限 ${maxBytes} バイト）${sizeHint}`);
  const bytes = await readFile(filePath);
  const text = bytes.toString("utf8").replace(/^﻿/, "");
  assertNoSecrets(text);
  let parsed;
  try { parsed = JSON.parse(text); } catch (error) { throw refuse(`JSON として読めません（${cleanInline(String(error?.message ?? error)).slice(0, 200)}）${jsonHint}`); }
  return { filePath, relativePath, text, parsed, sha256: sha256(bytes) };
}

/**
 * 答えのファイルの形を確かめる。上の階は rows の配列だけ。1 行が、旗の形の 1 回の呼び出しに当たる。
 * - fields: 行に書ける欄の名前。required: 必ず要る欄。値は文字列だけ（数・配列・入れ子は断る）。行は 1 件以上 ANSWER_ROWS_MAX 件まで。
 * - destination(row): 行き先の名前（同じ行き先が 2 行あれば断る。決まらない行は null）。
 * @returns {{ rows: object[]|null, problems: string[] }} 合わない時は rows が null で、problems に理由（行に当たる理由は「行 N: …」。N は 1 から）
 */
export function parseAnswerRows(parsed, { fields, required = [], destination = () => null }) {
  const problems = [];
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { rows: null, problems: ['上の階は { "rows": [ … ] } の形にします'] };
  const extra = Object.keys(parsed).filter((key) => key !== "rows");
  if (extra.length) problems.push(`上の階に書けるのは rows だけです（知らない欄: ${extra.map((key) => cleanInline(key).slice(0, 40)).join("、")}）`);
  if (!Array.isArray(parsed.rows)) return { rows: null, problems: [...problems, "rows（行の配列）がありません"] };
  if (parsed.rows.length === 0) problems.push("rows に行がありません（1 件以上書きます）");
  if (parsed.rows.length > ANSWER_ROWS_MAX) problems.push(`rows が ${parsed.rows.length} 行あります（上限 ${ANSWER_ROWS_MAX} 行。分けて記録します）`);
  const seen = new Map();
  parsed.rows.slice(0, ANSWER_ROWS_MAX + 1).forEach((row, at) => {
    const number = at + 1;
    if (!row || typeof row !== "object" || Array.isArray(row)) { problems.push(`行 ${number}: 行は { "欄": "値" } の形にします`); return; }
    const unknown = Object.keys(row).filter((key) => !fields.includes(key));
    if (unknown.length) problems.push(`行 ${number}: 知らない欄があります（${unknown.map((key) => cleanInline(key).slice(0, 40)).join("、")}）。書ける欄は ${fields.join("・")} です`);
    const notText = Object.keys(row).filter((key) => fields.includes(key) && typeof row[key] !== "string");
    if (notText.length) problems.push(`行 ${number}: 値は文字列だけです（文字列でない欄: ${notText.join("、")}）`);
    const missing = required.filter((key) => typeof row[key] !== "string" || !row[key].trim());
    if (missing.length && !notText.some((key) => missing.includes(key))) problems.push(`行 ${number}: ${missing.join("・")} が要ります`);
    if (unknown.length || notText.length || missing.length) return;
    const target = destination(row);
    if (target === null || target === undefined) return;
    if (seen.has(target)) problems.push(`行 ${number}: 行 ${seen.get(target)} と同じ行き先（${cleanInline(target).slice(0, 80)}）です。同じ行き先は 1 行にまとめます`);
    else seen.set(target, number);
  });
  return problems.length ? { rows: null, problems } : { rows: parsed.rows, problems: [] };
}

/**
 * 記録の後に、答えのファイルを消す（人の言葉は台帳に入った。同じ文の写しを残さない）。消すのは、読んだ時と同じ中身（sha256）のままの時だけ。
 * 消せなくても例外は投げない（記録は成功のまま）。
 * @returns {Promise<{ path: string, deleted: boolean, reason?: string }>}
 */
export async function removeAnswerFile(read) {
  try {
    const current = sha256(await readFile(read.filePath));
    if (current !== read.sha256) return { path: read.relativePath, deleted: false, reason: "読んだ後に中身が変わっていたので、消していません（記録したのは読んだ時の中身です）" };
    await unlink(read.filePath);
    return { path: read.relativePath, deleted: true };
  } catch (error) {
    return { path: read.relativePath, deleted: false, reason: `消せませんでした（${cleanInline(String(error?.code ?? error?.message ?? error)).slice(0, 80)}）。記録は済んでいるので、手で消してください` };
  }
}
