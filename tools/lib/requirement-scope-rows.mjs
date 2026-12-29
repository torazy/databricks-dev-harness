// 承認で固定した行の中身の控え。承認した範囲の確かめの頁（関門 requirement-scope）が、変わった行の「前の中身」を見せるのに使う。
// 受領証（requirementScopes）は行の指紋しか持たないので、指紋を作った元の形（鍵・列の名前・セル）を、承認のたびに新しいファイル 1 つに書く。
// - 置き場: work/evidence/approvals/<作業記録>-rows-<時刻>.json（同じ名前があれば番号を足す。既にあるファイルは書き換えない）。
// - 受領証にも artifactHashes にも入れない。このファイルが無い・壊れている・書き換えられている時も、承認の判定は変わらない。
// - 読む側は、中身から作り直した指紋が、差の元の受領証の指紋と同じ行だけを使う（合わない物は黙って捨てる）。
// - 秘密らしい値のある行は書かない。書けない時・読めない時は何も投げない（頁が「前の中身」を出せなくなるだけ）。
import { readdir, readFile, stat } from "node:fs/promises";
import { CHAT_EVIDENCE_DIRECTORY } from "./approval.mjs";
import { fixedRowFingerprint, REQUIREMENT_SET_DIRECTORY, requirementFixedRows } from "./requirements-approval.mjs";
import { compareCodePoints, parseRequirementSet, readRequirementSources } from "./requirements-model.mjs";
import { assertNoSecrets, atomicWrite, compactTimestamp, exists, pathInside, redact, SESSION_ID, timestamp } from "./shared.mjs";

export const SCOPE_ROWS_KIND = "requirement-scope-rows";
// 控えの 1 ファイルの大きさの上限（超える時は書かない・読まない）と、1 つの作業記録で読むファイルの数の上限（新しい順）。
export const SCOPE_ROWS_BYTE_LIMIT = 2 * 1024 * 1024;
export const SCOPE_ROWS_FILE_LIMIT = 40;
const FIELDS = Object.freeze(["rows", "productRows"]);
const NAME_TAIL = /^[0-9]{8}-[0-9]{6}-[0-9]{3}(?:-[0-9]+)?\.json$/;
const NOTE = "承認の時に固定した行の中身の控えです。承認した範囲の確かめの頁が、変わった行の前の中身を見せるのに使います。承認の判定には使いません（消しても判定は変わりません）。書き換えた行は、指紋が合わないので頁に出ません。";

const prefixOf = (session) => `${session}-rows-`;
const isSecretFree = (text) => { try { assertNoSecrets(text); } catch { return false; } return redact(text) === text; };
const indexKey = (field, key, print) => JSON.stringify([field, key, print]);

// 行 1 つに秘密らしい値が無いか（行の JSON と、鍵・列の名前・セルのそれぞれ）。
function rowIsSecretFree(row) {
  return [JSON.stringify(row), row.key, row.document ?? "", row.h2 ?? "", row.h3 ?? "", ...row.header, ...row.cells.map((cell) => cell ?? "")].every((text) => isSecretFree(String(text)));
}

/**
 * 範囲（受領証に書いた requirementScopes）が固定した行の中身を、新しいファイル 1 つに書く。何があっても投げない。
 * 今の正本を読み直し、作り直した指紋が範囲の指紋と同じ行だけを書く。
 * @returns {Promise<string|null>}  書いたファイル（根からの相対パス）。書かなかった時は null。
 */
export async function saveScopeRows(root, session, gate, scopes) {
  try {
    if (typeof session !== "string" || !SESSION_ID.test(session) || !Array.isArray(scopes) || !scopes.length) return null;
    const dir = pathInside(root, REQUIREMENT_SET_DIRECTORY);
    if (!await exists(dir)) return null;
    const model = parseRequirementSet(await readRequirementSources(dir));
    const seen = new Set(), rows = [];
    for (const scope of scopes) {
      let fixed = [];
      try { fixed = requirementFixedRows(model, scope); } catch { continue; }
      for (const row of fixed) {
        const text = JSON.stringify(row);
        if (seen.has(text)) continue;
        seen.add(text);
        if (rowIsSecretFree(row)) rows.push(text);
      }
    }
    if (!rows.length) return null;
    const head = { schemaVersion: 1, kind: SCOPE_ROWS_KIND, sessionId: session, gate: String(gate), createdAt: timestamp(), note: NOTE };
    const body = `{\n${Object.entries(head).map(([name, value]) => ` ${JSON.stringify(name)}: ${JSON.stringify(value)},`).join("\n")}\n "rows": [\n${rows.map((text) => `  ${text}`).join(",\n")}\n ]\n}\n`;
    if (Buffer.byteLength(body) > SCOPE_ROWS_BYTE_LIMIT || !isSecretFree(body)) return null;
    const stamp = compactTimestamp();
    let path = `${CHAT_EVIDENCE_DIRECTORY}/${prefixOf(session)}${stamp}.json`;
    for (let count = 2; await exists(pathInside(root, path)); count += 1) path = `${CHAT_EVIDENCE_DIRECTORY}/${prefixOf(session)}${stamp}-${count}.json`;
    await atomicWrite(pathInside(root, path), body);
    return path;
  } catch { return null; }
}

const isText = (value) => typeof value === "string";
const isTextOrNull = (value) => value === null || isText(value);

// 控えの行 1 つを、指紋を作った元の形に直す（形が違えば null）。
function formOf(row) {
  if (!row || typeof row !== "object" || Array.isArray(row) || !FIELDS.includes(row.field) || !isText(row.key)) return null;
  if (!Array.isArray(row.header) || !row.header.every(isText) || !Array.isArray(row.cells)) return null;
  if (row.field === "rows") {
    if (!isText(row.document) || !isTextOrNull(row.h2) || !isTextOrNull(row.h3) || !row.cells.every(isText)) return null;
    return { document: row.document, h2: row.h2, h3: row.h3, header: [...row.header], cells: [...row.cells] };
  }
  if (!row.cells.every(isTextOrNull)) return null;
  return { header: [...row.header], cells: [...row.cells] };
}

/**
 * 作業記録の控えを読み、指紋から前の中身を引く関数を返す。何があっても投げない（読めない物は無い物と同じ）。
 * 返す関数は、欄（rows・productRows）と鍵と受領証の指紋を受け、控えの中身から作り直した指紋がその指紋と同じ時だけ、中身を返す。
 * @returns {Promise<(field: string, key: string, print: string) => null|{ document?: string, h2?: string|null, h3?: string|null, header: string[], cells: (string|null)[] }>}
 */
export async function readScopeRows(root, session) {
  const found = new Map();
  try {
    if (typeof session !== "string" || !SESSION_ID.test(session)) return () => null;
    const dir = pathInside(root, CHAT_EVIDENCE_DIRECTORY);
    const prefix = prefixOf(session);
    const names = (await readdir(dir)).filter((name) => name.startsWith(prefix) && NAME_TAIL.test(name.slice(prefix.length))).sort(compareCodePoints).reverse().slice(0, SCOPE_ROWS_FILE_LIMIT);
    for (const name of names) {
      try {
        const path = pathInside(root, `${CHAT_EVIDENCE_DIRECTORY}/${name}`);
        const info = await stat(path);
        if (!info.isFile() || info.size > SCOPE_ROWS_BYTE_LIMIT) continue;
        const value = JSON.parse(await readFile(path, "utf8"));
        if (!value || value.kind !== SCOPE_ROWS_KIND || !Array.isArray(value.rows)) continue;
        for (const row of value.rows) {
          const form = formOf(row);
          if (!form) continue;
          const print = fixedRowFingerprint(row.field, form);
          const key = indexKey(row.field, row.key, print);
          if (print && !found.has(key)) found.set(key, form);
        }
      } catch { /* 読めないファイルは無い物と同じ */ }
    }
  } catch { /* 置き場が無い */ }
  return (field, key, print) => (typeof print === "string" ? found.get(indexKey(field, key, print)) ?? null : null);
}
