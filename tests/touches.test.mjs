// task の触る範囲（touches）の読み方と並行の可否。純関数だけを試す（ファイル・git を使わない）。
import test from "node:test";
import assert from "node:assert/strict";
import { classifyTouch, globsMeet, outsideTouches, parallelReady, parallelVerdict, pathCovered, readTouches, touchesMeet, PARALLEL_REASONS } from "../tools/lib/touches.mjs";

const glob = (value) => {
  const item = classifyTouch(value);
  assert.equal(item.kind, "file", `${value} はファイルの glob`);
  return item.segments;
};
const meet = (a, b) => globsMeet(glob(a), glob(b));

test("ファイルの glob 同士は、リテラル・* と ?・末尾と途中の **・前方一致・大文字小文字で交わりを判定する", () => {
  // リテラル同士（大文字小文字を区別しない）
  assert.equal(meet("src/a.js", "src/a.js"), true);
  assert.equal(meet("src/a.js", "SRC/A.JS"), true, "大文字小文字は区別しない");
  assert.equal(meet("src/a.js", "src/b.js"), false);
  assert.equal(meet("apps/sales/x.ts", "apps/stock/x.ts"), false, "途中の区切りが違えば交わらない");
  // * と ?（リテラルとワイルドカードは正規表現で当てる）
  assert.equal(meet("src/*.js", "src/a.js"), true);
  assert.equal(meet("src/*.js", "src/a.css"), false);
  assert.equal(meet("out/app-0?.txt", "out/app-01.txt"), true);
  assert.equal(meet("out/app-0?.txt", "out/app-011.txt"), false, "? は 1 文字");
  assert.equal(meet("src/*.JS", "src/a.js"), true, "ワイルドカードの照合も大文字小文字を区別しない");
  assert.equal(meet("src/*/a.js", "src/x/b.js"), false, "* は 1 つの区切りの中だけ");
  // ワイルドカード同士は交わるとする（確かに交わらないと言えない）
  assert.equal(meet("src/*.js", "src/*.css"), true);
  // ** は区切り全体で、そこから先は交わる
  assert.equal(meet("src/**", "src/deep/a/b.js"), true, "末尾の **");
  assert.equal(meet("src/**/a.js", "src/x/y/b.js"), true, "途中の ** は迷ったら交わる");
  assert.equal(meet("src/**", "lib/a.js"), false, "** の前の区切りが違えば交わらない");
  assert.equal(meet("**", "anything/at/all.txt"), true);
  // 前方一致（片方が先に尽きる。リテラルはフォルダーとも読める）
  assert.equal(meet("src/a", "src/a/b.js"), true);
  assert.equal(meet("src", "lib/a.js"), false);
});

test("uc: と screen: と none の判定（大文字小文字を区別しない UC の名前、種類が違えば交わらない）", () => {
  assert.deepEqual(classifyTouch("uc:Main.Sales.Orders"), { kind: "uc", value: "uc:Main.Sales.Orders", name: "main.sales.orders" });
  assert.equal(touchesMeet("uc:main.sales.orders", "uc:MAIN.SALES.ORDERS"), true);
  assert.equal(touchesMeet("uc:main.sales.orders", "uc:main.sales.daily"), false);
  assert.equal(touchesMeet("uc:none", "uc:main.sales.orders"), false, "uc:none は表を触らない");
  assert.deepEqual(classifyTouch("screen:UI-01"), { kind: "screen", value: "screen:UI-01", id: "UI-01" });
  assert.equal(touchesMeet("screen:UI-01", "screen:UI-01"), true);
  assert.equal(touchesMeet("screen:UI-01", "screen:UI-02"), false);
  assert.equal(touchesMeet("screen:none", "screen:UI-01"), false);
  assert.equal(touchesMeet("uc:main.sales.orders", "src/**"), false, "種類が違えば交わらない");
  assert.equal(classifyTouch("uc:none").none, true);
  assert.equal(classifyTouch("screen:none").none, true);
  const read = readTouches(["src/**", "uc:none", "screen:UI-03"]);
  assert.deepEqual(read.declared, { file: true, uc: true, screen: true });
  assert.deepEqual(read.uc, []);
  assert.deepEqual(read.screen, ["UI-03"]);
  assert.deepEqual(read.undecidable, []);
});

test("判定できない形（ブレース・文字クラス・!・バックスラッシュ・..・.・絶対パス・ドライブ文字・空の区切り・区切りの一部の **・3 つでない uc:・記号の uc:・形違いの screen:・none と値の混在）", () => {
  for (const value of [
    "src/{a,b}/**", "src/[ab].js", "!src/a.js", "src\\a.js", "src/../a.js", "./src/a.js", "/etc/passwd", "C:/src/a.js",
    "src//a.js", "src/", "src/a**/b.js", "src/**.js", "uc:main.sales", "uc:main.sales.orders.x", "uc:main.*.orders", "uc:main.sa-les.orders",
    "screen:01", "screen:UI-1", "screen:UI-01a", "screen:", "",
  ]) {
    assert.equal(classifyTouch(value).kind, "undecidable", `${JSON.stringify(value)} は判定できない`);
    assert.equal(touchesMeet(value, "zzz/unrelated.txt"), true, `${JSON.stringify(value)}: 判定できない値は迷ったら交わる`);
  }
  assert.deepEqual(readTouches(["src/**", "uc:none", "uc:main.sales.orders", "screen:none"]).undecidable, ["uc:none", "uc:main.sales.orders"], "uc:none と uc: の値の混在");
  assert.deepEqual(readTouches(["src/**", "uc:none", "screen:none", "screen:UI-01"]).undecidable, ["screen:none", "screen:UI-01"], "screen:none と screen: の値の混在");
});

test("カンマを含むファイルの値（0.13.0 で繰り返しの --touches から保存された apps/a,apps/b など）は判定できず、その task は並列にならない", () => {
  for (const value of ["apps/a,apps/b", "apps/a,b", "a,b", "src/x,y/**"]) {
    const item = classifyTouch(value);
    assert.equal(item.kind, "undecidable", `${value} は判定できない`);
    assert.match(item.why, /カンマ/);
    assert.equal(touchesMeet(value, "zzz/unrelated.txt"), true, `${value}: 迷ったら交わる`);
  }
  // 0.13.0 の取りこぼし: apps/a,apps/b を 1 つのファイル名と読むと apps/b/** と交わらないと判定していた。
  const legacy = { id: "T-01", touches: ["apps/a,apps/b", "uc:none", "screen:none"] };
  const other = { id: "T-02", touches: ["apps/b/**", "uc:none", "screen:none"] };
  assert.deepEqual(parallelReady(legacy), { ok: false, reason: "undecidable", owner: "T-01", values: ["apps/a,apps/b"] });
  assert.equal(parallelVerdict(legacy, other).ok, false);
  assert.equal(parallelVerdict(legacy, other).reason, "undecidable");
  // 割って保存した形（今の task create）は判定でき、正しく交わる。
  assert.deepEqual(parallelVerdict({ id: "T-03", touches: ["apps/a", "apps/b", "uc:none", "screen:none"] }, other), { ok: false, reason: "overlap", with: "T-02", values: ["apps/b", "apps/b/**"] });
});

test("`/` を含まないワイルドカードの型（*.js・*・?）は判定できず迷ったら交わり、`**` 単独と `/` を含む型は今どおり判定する", () => {
  // .gitignore の感覚で「全部の .js」のつもりで書いた *.js が、src/a.js と交わらないと判定されないこと
  for (const value of ["*.js", "*", "app-0?.txt", "*.JS", "?"]) {
    const item = classifyTouch(value);
    assert.equal(item.kind, "undecidable", `${value} は判定できない`);
    assert.match(item.why, /\/ を含まないワイルドカード/);
    assert.equal(touchesMeet(value, "src/a.js"), true, `${value} は深い path とも交わるとする`);
    assert.equal(touchesMeet(value, "zzz/unrelated.txt"), true, `${value}: 迷ったら交わる`);
  }
  assert.deepEqual(parallelReady({ id: "T-09", touches: ["*.js", "uc:none", "screen:none"] }), { ok: false, reason: "undecidable", owner: "T-09", values: ["*.js"] }, "その task は 1 本だけで走る");
  // `/` を含まないリテラルと `**` 単独は判定できる
  assert.equal(classifyTouch("README.md").kind, "file");
  assert.equal(classifyTouch("**").kind, "file");
  assert.equal(touchesMeet("**", "src/a.js"), true);
  assert.equal(touchesMeet("README.md", "src/a.js"), false);
  // `/` を含む型は今どおり（* は / をまたがない）
  assert.equal(touchesMeet("src/*.js", "src/a.js"), true);
  assert.equal(touchesMeet("src/*.js", "src/deep/a.js"), false, "* は / をまたがない（どの深さにも当てたいなら src/**）");
  assert.equal(touchesMeet("src/**", "src/deep/a.js"), true);
  assert.equal(touchesMeet("lib/*.js", "src/a.js"), false);
  assert.equal(touchesMeet("**/*.js", "src/deep/a.css"), true, "先頭の ** から先は交わる");
});

const task = (id, touches, depends_on = []) => ({ id, touches, depends_on });
const FULL = (file, uc = "uc:none", screen = "screen:none") => [file, uc, screen];

test("並行の可否は、宣言が欠ける・判定できない・依存（推移的）・ファイル・UC・画面の重なりで理由と相手を返し、全部満たす時だけ ok", () => {
  assert.deepEqual(PARALLEL_REASONS, ["undeclared", "undecidable", "depends", "overlap"]);
  const a = task("T-01", FULL("src/a/**", "uc:main.sales.orders", "screen:UI-01"));
  // 全部満たす
  assert.deepEqual(parallelVerdict(a, task("T-02", FULL("src/b/**", "uc:main.sales.daily", "screen:UI-02"))), { ok: true });
  assert.deepEqual(parallelVerdict(task("T-01", FULL("src/a/**")), task("T-02", FULL("src/b/**"))), { ok: true }, "uc:none・screen:none 同士は交わらない");
  // 宣言が欠ける（相手の側でも見る）
  assert.deepEqual(parallelVerdict(a, task("T-02", ["src/b/**"])), { ok: false, reason: "undeclared", with: "T-02", owner: "T-02", values: ["uc", "screen"] });
  assert.deepEqual(parallelVerdict(task("T-03", []), a), { ok: false, reason: "undeclared", with: "T-01", owner: "T-03", values: ["file", "uc", "screen"] });
  assert.deepEqual(parallelVerdict(task("T-03", ["uc:none", "screen:none"]), a).values, ["file"], "ファイルは 1 件以上要る");
  assert.deepEqual(parallelVerdict(task("T-03", undefined), a).reason, "undeclared", "touches の欄が無い task");
  // 判定できない
  assert.deepEqual(parallelVerdict(a, task("T-02", FULL("src/{b,c}/**"))), { ok: false, reason: "undecidable", with: "T-02", owner: "T-02", values: ["src/{b,c}/**"] });
  // 依存（推移的）
  const records = [task("T-05", FULL("x/**"), ["T-04"]), task("T-04", FULL("y/**"), ["T-01"])];
  assert.deepEqual(parallelVerdict(records[0], a, records), { ok: false, reason: "depends", with: "T-01", values: ["T-01"] }, "T-05 → T-04 → T-01");
  assert.deepEqual(parallelVerdict(a, records[0], records), { ok: false, reason: "depends", with: "T-05", values: ["T-01"] });
  // ファイル・UC・画面の重なり（交わった両側の値）
  assert.deepEqual(parallelVerdict(a, task("T-02", FULL("src/a/x.js", "uc:main.sales.daily", "screen:UI-02"))), { ok: false, reason: "overlap", with: "T-02", values: ["src/a/**", "src/a/x.js"] });
  assert.deepEqual(parallelVerdict(a, task("T-02", FULL("src/b/**", "uc:MAIN.sales.orders", "screen:UI-02"))), { ok: false, reason: "overlap", with: "T-02", values: ["uc:main.sales.orders", "uc:MAIN.sales.orders"] });
  assert.deepEqual(parallelVerdict(a, task("T-02", FULL("src/b/**", "uc:main.sales.daily", "screen:UI-01"))), { ok: false, reason: "overlap", with: "T-02", values: ["screen:UI-01"] });
  // 1 つの task の形
  assert.deepEqual(parallelReady(a), { ok: true });
  assert.deepEqual(parallelReady(task("T-09", ["src/**"])), { ok: false, reason: "undeclared", owner: "T-09", values: ["uc", "screen"] });
  assert.deepEqual(parallelReady(task("T-09", FULL("src/[a].js"))), { ok: false, reason: "undecidable", owner: "T-09", values: ["src/[a].js"] });
});

// ---- 変更 ⊆ 宣言 -------------------------------------------------------------

const covered = (path, value) => pathCovered(path, glob(value));

test("pathCovered はリテラル・フォルダーとしての前方一致・* と ?・末尾と途中の **・** 単独・大文字小文字でパスが glob に入るかを見る", () => {
  // リテラル
  assert.equal(covered("src/a.js", "src/a.js"), true);
  assert.equal(covered("src/b.js", "src/a.js"), false);
  assert.equal(covered("README.md", "README.md"), true);
  // 大文字小文字は区別しない（リテラルもワイルドカードも）
  assert.equal(covered("SRC/A.JS", "src/a.js"), true);
  assert.equal(covered("src/A.JS", "src/*.js"), true);
  // フォルダーとしての前方一致（glob が先に尽きたら入る）
  assert.equal(covered("src/a/b.js", "src/a"), true);
  assert.equal(covered("src/a/deep/b.js", "src"), true);
  assert.equal(covered("src/ab/c.js", "src/a"), false, "区切りの途中の前方一致ではない");
  assert.equal(covered("src", "src/a.js"), false, "パスが先に尽きて ** でない区切りが残れば入らない");
  // * と ?（* は / をまたがない）
  assert.equal(covered("src/a.js", "src/*.js"), true);
  assert.equal(covered("src/a.css", "src/*.js"), false);
  assert.equal(covered("src/deep/a.js", "src/*.js"), false, "* は 1 つの区切りの中だけ");
  assert.equal(covered("out/app-01.txt", "out/app-0?.txt"), true);
  assert.equal(covered("out/app-011.txt", "out/app-0?.txt"), false, "? は 1 文字");
  assert.equal(covered("src/x/a.js", "src/*/a.js"), true);
  assert.equal(covered("src/x/b.js", "src/*/a.js"), false);
  // 末尾の **
  assert.equal(covered("src/a.js", "src/**"), true);
  assert.equal(covered("src/deep/a/b.js", "src/**"), true);
  assert.equal(covered("src", "src/**"), true, "残りが ** だけなら 0 個の区切りに当たる");
  assert.equal(covered("lib/a.js", "src/**"), false);
  // 途中の **（0 個以上の区切り）
  assert.equal(covered("src/a.js", "src/**/a.js"), true, "0 個");
  assert.equal(covered("src/x/y/a.js", "src/**/a.js"), true, "2 個");
  assert.equal(covered("src/x/y/b.js", "src/**/a.js"), false);
  assert.equal(covered("src/x/a.js/more", "src/**/a.js"), true, "a.js をフォルダーと読む");
  assert.equal(covered("deep/a/b.js", "**/*.js"), true);
  assert.equal(covered("deep/a/b.css", "**/*.js"), false);
  // ** 単独は全部
  assert.equal(covered("anything/at/all.txt", "**"), true);
  assert.equal(covered("x", "**"), true);
});

test("outsideTouches はファイルの glob に入らないパスを返し、ファイルの宣言が無い・判定できない値がある時は checked: false で検査しない", () => {
  const touches = ["apps/sales/**", "docs/product/architecture/sales.md", "uc:main.sales.orders", "screen:UI-01"];
  assert.deepEqual(outsideTouches(["apps/sales/src/a.ts", "Docs/Product/Architecture/Sales.md"], touches), { checked: true, outside: [] });
  assert.deepEqual(outsideTouches(["apps/sales/src/a.ts", "apps/stock/b.ts", "package.json"], touches), { checked: true, outside: ["apps/stock/b.ts", "package.json"] });
  assert.deepEqual(outsideTouches([], touches), { checked: true, outside: [] });
  // uc: と screen: は見ない（その値はファイルに当てない）
  assert.deepEqual(outsideTouches(["uc:main.sales.orders"], ["src/**", "uc:main.sales.orders", "screen:none"]), { checked: true, outside: ["uc:main.sales.orders"] });
  // ファイルの宣言が無い
  for (const none of [[], undefined, ["uc:none", "screen:none"], ["uc:main.sales.orders"]]) {
    assert.deepEqual(outsideTouches(["anything.txt"], none), { checked: false, outside: [] }, JSON.stringify(none));
  }
  // 判定できない値がある（その task は 1 本だけで走るので検査しない）
  for (const undecidable of [["src/**", "src/{a,b}/**"], ["*.js", "uc:none", "screen:none"], ["src/**", "uc:none", "uc:main.sales.orders"], ["apps/a,apps/b", "uc:none", "screen:none"]]) {
    assert.deepEqual(outsideTouches(["anything.txt"], undecidable), { checked: false, outside: [] }, JSON.stringify(undecidable));
  }
});

test("健全性 — 同じパスが 2 つの glob の両方に入るなら globsMeet は true（変更 ⊆ 宣言 と 宣言が交わらない から 変更が交わらない が言える）", () => {
  const globs = [
    "src/a.js", "SRC/A.JS", "src/b.js", "src", "src/a", "src/*.js", "src/*", "src/?.js", "src/*/a.js", "src/x/*.js",
    "src/**", "src/**/a.js", "**/*.js", "**", "lib/**", "out/app-0?.txt", "out/*.txt", "src/x", "src/x/y/a.js", "README.md",
  ];
  const paths = [
    "src/a.js", "src/b.js", "src/x/a.js", "src/x/y/a.js", "src/x/b.js", "src/a/b.js", "lib/a.js", "out/app-01.txt", "out/app-011.txt",
    "README.md", "readme.md", "src", "src/x", "src/a.js/inner.txt", "deep/q.js", "SRC/X/A.JS",
  ];
  let pairs = 0;
  for (const path of paths) {
    const hits = globs.filter((value) => covered(path, value));
    for (const a of hits) for (const b of hits) {
      pairs += 1;
      assert.equal(meet(a, b), true, `${path} は ${a} と ${b} の両方に入るので交わる`);
    }
  }
  assert.ok(pairs > 100, `確かめた組の数: ${pairs}`);
  // 対偶の代表: 交わらない宣言の組は、どのパスにも同時に入らない
  for (const [a, b] of [["src/a.js", "src/b.js"], ["src/**", "lib/**"], ["src/*.js", "src/x/*.js"], ["out/app-0?.txt", "src/**"]]) {
    assert.equal(meet(a, b), false, `${a} と ${b}`);
    assert.ok(paths.every((path) => !(covered(path, a) && covered(path, b))), `${a} と ${b} の両方に入るパスは無い`);
  }
});
