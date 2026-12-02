// task の触る範囲（touches）の読み方と、2 つの task を同時に走らせてよいかの判定。
// touches の 1 件は次のどれか: `uc:<catalog>.<schema>.<table>`（`uc:none` は表を触らない）、`screen:UI-NN`（`screen:none` は画面を触らない）、
// それ以外はファイルの glob（案件の根からの相対で `/` 区切り。区切りごとにリテラル・`*` と `?` を含む区切り・区切り全体の `**`。`*` は `/` をまたがない）。
// `/` を含まないワイルドカードの型（`*.js` など）は判定できない（`**` 単独を除く）。カンマを含むファイルの値も判定できない。
// 交わらないと言えるのは確かな時だけ。判定できない形は「判定できない」とし、drive はその task を 1 本だけで走らせる。
// 「変更 ⊆ 宣言」の検査: drive は merge の前に、task の枝が変えたファイル（git の差分）がどれもファイルの glob のどれかに入るかを
// outsideTouches で確かめる（pathCovered は globsMeet と同じ読み方。glob が先に尽きたらフォルダーとして入る）。
// 健全性: あるパスが glob A と glob B の両方に入るなら globsMeet(A, B) は true になる。よって「変更 ⊆ 宣言」と「宣言が交わらない」から
// 「同時に走った 2 つの task の変更が交わらない」が言える。ただしこれは ASCII の範囲で言えること。Unicode の一部の文字（Kelvin 記号 U+212A など）では
// toLowerCase と正規表現の i の大文字小文字の扱いが違い、成り立たないことがある。その時も従来どおり merge の衝突か本線の審判で止まる。
// uc: と screen: は git の差分で確かめられないので、この検査では見ない。
// どれも純関数（ファイルも git も読まない）。

const UC = /^uc:/i;
const SCREEN = /^screen:/i;
const UC_NAME = /^([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)$/;
const SCREEN_ID = /^UI-[0-9]{2,}$/;
// ファイルの glob で判定できない文字: ブレース・文字クラス・否定・バックスラッシュ・コロン（ドライブ文字・Windows で使えない名前）。
const FILE_UNDECIDABLE = /[{}[\]!\\:]/;

/** 判定の理由（parallelVerdict の reason）。 */
export const PARALLEL_REASONS = Object.freeze(["undeclared", "undecidable", "depends", "overlap"]);

/**
 * touches の 1 件を分ける。戻り値は次のどれか。
 * { kind: "file", value, segments } / { kind: "uc", value, name }（name は小文字の catalog.schema.table）/ { kind: "uc", value, none: true }
 * / { kind: "screen", value, id } / { kind: "screen", value, none: true } / { kind: "undecidable", value, why }
 */
export function classifyTouch(value) {
  const text = String(value ?? "");
  if (!text.trim()) return { kind: "undecidable", value: text, why: "空" };
  if (UC.test(text)) {
    const name = text.slice(3);
    if (name.toLowerCase() === "none") return { kind: "uc", value: text, none: true };
    const match = name.match(UC_NAME);
    if (!match) return { kind: "undecidable", value: text, why: "uc: は catalog.schema.table の 3 つの名前（英数字と _）" };
    return { kind: "uc", value: text, name: match.slice(1, 4).join(".").toLowerCase() };
  }
  if (SCREEN.test(text)) {
    const id = text.slice(7);
    if (id.toLowerCase() === "none") return { kind: "screen", value: text, none: true };
    if (!SCREEN_ID.test(id)) return { kind: "undecidable", value: text, why: "screen: は画面設計書の画面 ID（UI-NN）" };
    return { kind: "screen", value: text, id };
  }
  if (FILE_UNDECIDABLE.test(text)) return { kind: "undecidable", value: text, why: "ブレース・文字クラス・!・バックスラッシュ・コロン（ドライブ文字）は判定できない" };
  // ブレースの外のカンマは task create が割るので、ここに残るのは 0.13.0 で保存された値か手で書いた値。
  // 1 つの値に複数のパスを書いたものと読めるので、1 つのファイル名として「交わらない」と言わない。
  if (text.includes(",")) return { kind: "undecidable", value: text, why: "カンマ（1 つの値に複数のパスを書いたように見える。planned・blocked の間に task update --touches で入れ直す）" };
  if (text.startsWith("/")) return { kind: "undecidable", value: text, why: "絶対パス" };
  const segments = text.split("/");
  for (const segment of segments) {
    if (!segment) return { kind: "undecidable", value: text, why: "空の区切り" };
    if (segment === "." || segment === "..") return { kind: "undecidable", value: text, why: ". と .. の区切り" };
    if (segment.includes("**") && segment !== "**") return { kind: "undecidable", value: text, why: "区切りの一部だけの **" };
  }
  // `/` を含まないワイルドカードの型（`*.js`・`*`・`app-0?.txt`）。ここでは根の 1 つの区切りにしか当てない（`*` は `/` をまたがない）が、
  // .gitignore・git pathspec の感覚では「どの深さでも」と読まれ、書いた人の意図と逆に「交わらない」と言いかねないので判定できないとする。
  // `**` 単独（全部）と `/` を含む型（`src/*.js`）は判定できる。
  if (segments.length === 1 && text !== "**" && /[*?]/.test(text)) return { kind: "undecidable", value: text, why: "/ を含まないワイルドカード（どの深さにも当てたいならフォルダーを書く。例 src/**）" };
  return { kind: "file", value: text, segments };
}

/**
 * task の touches の配列を読む。
 * 戻り値 { files: [segments...], uc: [name...], screen: [id...], declared: { file, uc, screen }, undecidable: [value...] }。
 * declared.uc は `uc:` の値（`uc:none` を含む）が 1 つでもあれば true。`none` と同じ種類の他の値を一緒に書いたものは判定できない。
 */
export function readTouches(touches) {
  const values = Array.isArray(touches) ? touches : [];
  const out = { files: [], fileValues: [], uc: [], ucValues: [], screen: [], screenValues: [], declared: { file: false, uc: false, screen: false }, undecidable: [] };
  const none = { uc: [], screen: [] };
  for (const value of values) {
    const item = classifyTouch(value);
    if (item.kind === "undecidable") { out.undecidable.push(item.value); continue; }
    if (item.kind === "file") {
      out.declared.file = true;
      out.files.push(item.segments);
      out.fileValues.push(item.value);
      continue;
    }
    out.declared[item.kind] = true;
    if (item.none) { none[item.kind].push(item.value); continue; }
    if (item.kind === "uc") { out.uc.push(item.name); out.ucValues.push(item.value); }
    else { out.screen.push(item.id); out.screenValues.push(item.value); }
  }
  for (const kind of ["uc", "screen"]) {
    if (none[kind].length && (out[kind].length || none[kind].length > 1)) out.undecidable.push(...none[kind], ...out[`${kind}Values`]);
  }
  return out;
}

function segmentPattern(segment) {
  const source = [...segment].map((char) => (char === "*" ? "[^/]*" : char === "?" ? "[^/]" : char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("");
  return new RegExp(`^${source}$`, "i");
}

/**
 * 2 つのファイルの glob（classifyTouch の segments）が交わりうるか。交わらないと確かに言える時だけ false。
 * 先頭の区切りから比べ、どちらかが `**` なら交わる。リテラル同士は大文字小文字を区別せずに一致を見る。
 * リテラルとワイルドカードは正規表現で当たるかを見る。ワイルドカード同士は交わるとする。
 * 片方が先に尽きたら交わる（リテラルはフォルダーとも読めるため）。最後まで来たら交わる。
 */
export function globsMeet(a, b) {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a[index], y = b[index];
    if (x === "**" || y === "**") return true;
    const wildX = /[*?]/.test(x), wildY = /[*?]/.test(y);
    if (wildX && wildY) continue;
    if (!wildX && !wildY) {
      if (x.toLowerCase() !== y.toLowerCase()) return false;
      continue;
    }
    const [pattern, literal] = wildX ? [x, y] : [y, x];
    if (!segmentPattern(pattern).test(literal)) return false;
  }
  return true;
}

/**
 * 具体的なファイルのパス（案件の根からの相対で `/` 区切り）が 1 つのファイルの glob（classifyTouch の segments）に入るか。
 * 区切りごとに、リテラルは大文字小文字を区別せずに一致、`*` と `?` を含む区切りは正規表現で当て、区切り全体の `**` は 0 個以上の区切りに当たる。
 * glob が先に尽きてパスが残る時は、glob をフォルダーと読んで入る（globsMeet の「片方が先に尽きたら交わる」と揃える）。
 * パスが先に尽きて glob が残る時は、残りが全部 `**` の時だけ入る。
 */
export function pathCovered(path, segments) {
  const parts = String(path ?? "").split("/");
  const covered = (i, j) => {
    if (j === segments.length) return true;
    if (segments[j] === "**") {
      for (let k = i; k <= parts.length; k += 1) if (covered(k, j + 1)) return true;
      return false;
    }
    if (i === parts.length) return false;
    const segment = segments[j], part = parts[i];
    const ok = /[*?]/.test(segment) ? segmentPattern(segment).test(part) : segment.toLowerCase() === part.toLowerCase();
    return ok && covered(i + 1, j + 1);
  };
  return covered(0, 0);
}

/**
 * 変えたファイルのうち、task の touches のどのファイルの glob にも入らないもの。戻り値 { checked, outside: [path...] }。
 * ファイルの glob が 1 件以上あり、判定できない値が無い時だけ checked: true にして確かめる。
 * それ以外（ファイルの宣言が無い・判定できない値がある。その task は 1 本だけで走る）は checked: false, outside: []。
 * uc: と screen: は git の差分で確かめられないので見ない。
 */
export function outsideTouches(paths, touches) {
  const info = readTouches(touches);
  if (!info.files.length || info.undecidable.length) return { checked: false, outside: [] };
  const outside = (Array.isArray(paths) ? paths : []).filter((path) => !info.files.some((segments) => pathCovered(path, segments)));
  return { checked: true, outside };
}

/** 2 つの touches の文字列（ファイルの glob）が交わりうるか。どちらかが判定できない形なら true（迷ったら交わる）。 */
export function touchesMeet(left, right) {
  const a = classifyTouch(left), b = classifyTouch(right);
  if (a.kind !== b.kind || a.kind === "undecidable") return a.kind === "undecidable" || b.kind === "undecidable";
  if (a.kind === "file") return globsMeet(a.segments, b.segments);
  if (a.none || b.none) return false;
  return a.kind === "uc" ? a.name === b.name : a.id === b.id;
}

function dependencyClosure(id, byId) {
  const seen = new Set();
  const stack = [...(byId.get(id)?.depends_on ?? [])];
  while (stack.length) {
    const next = stack.pop();
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(byId.get(next)?.depends_on ?? []));
  }
  return seen;
}

/**
 * task a と b を同時に走らせてよいか。records は依存を推移的にたどるための task の一覧（a・b を含まなくてもよい）。
 * 戻り値: { ok: true } か、{ ok: false, reason, with, owner?, values }。
 * reason: undecidable（判定できない値がある。owner はその task、values はその値）、
 * undeclared（ファイル 1 件以上・uc:・screen: の 3 種類のどれかが無い。owner はその task、values は欠けた種類 file / uc / screen）、
 * depends（どちらかがもう片方の依存に推移的に入っている。values は依存の側の task ID）、
 * overlap（ファイル・UC・画面のどれかが交わる。values は交わった a 側と b 側の値）。with は相手（b）の ID。
 */
export function parallelVerdict(a, b, records = []) {
  const byId = new Map([...records, a, b].map((record) => [record.id, record]));
  const read = new Map([[a.id, readTouches(a.touches)], [b.id, readTouches(b.touches)]]);
  for (const task of [a, b]) {
    const info = read.get(task.id);
    if (info.undecidable.length) return { ok: false, reason: "undecidable", with: b.id, owner: task.id, values: [...new Set(info.undecidable)] };
  }
  for (const task of [a, b]) {
    const missing = ["file", "uc", "screen"].filter((kind) => !read.get(task.id).declared[kind]);
    if (missing.length) return { ok: false, reason: "undeclared", with: b.id, owner: task.id, values: missing };
  }
  if (dependencyClosure(a.id, byId).has(b.id)) return { ok: false, reason: "depends", with: b.id, values: [b.id] };
  if (dependencyClosure(b.id, byId).has(a.id)) return { ok: false, reason: "depends", with: b.id, values: [a.id] };
  const left = read.get(a.id), right = read.get(b.id);
  const values = [];
  left.files.forEach((segments, i) => right.files.forEach((other, j) => { if (globsMeet(segments, other)) values.push(left.fileValues[i], right.fileValues[j]); }));
  left.uc.forEach((name, i) => right.uc.forEach((other, j) => { if (name === other) values.push(left.ucValues[i], right.ucValues[j]); }));
  left.screen.forEach((id, i) => right.screen.forEach((other, j) => { if (id === other) values.push(left.screenValues[i], right.screenValues[j]); }));
  if (values.length) return { ok: false, reason: "overlap", with: b.id, values: [...new Set(values)] };
  return { ok: true };
}

/** 1 つの task が並行にしてよい形か（3 種類を全部宣言し、全件が判定できる）。drive が 1 本だけで走らせるかを決める。 */
export function parallelReady(task) {
  const info = readTouches(task.touches);
  if (info.undecidable.length) return { ok: false, reason: "undecidable", owner: task.id, values: [...new Set(info.undecidable)] };
  const missing = ["file", "uc", "screen"].filter((kind) => !info.declared[kind]);
  if (missing.length) return { ok: false, reason: "undeclared", owner: task.id, values: missing };
  return { ok: true };
}
