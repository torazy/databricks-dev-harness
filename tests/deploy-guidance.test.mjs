import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// 配備の入口と、案件内のスクリプトの扱いの案内。
// skill は正本（harness/skills/）と生成物（.claude/skills/・.github/skills/）の両方を読む。
const repository = fileURLToPath(new URL("../", import.meta.url));
const skillCopies = name => ["harness/skills", ".claude/skills", ".github/skills"].map(dir => dir + "/" + name + "/SKILL.md");
const read = path => readFile(join(repository, path), "utf8");

// 番号付きの手順 n（行頭の「n. 」）から、次の手順の直前までを返す。
function step(text, n) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => line.startsWith(n + ". "));
  assert.ok(start >= 0, "手順 " + n + " が見つからない");
  const end = lines.findIndex((line, index) => index > start && /^\d+\. /.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

test("release-work の手順 6 は、配備をスクリプトファイルで包まない旨を書く", async () => {
  for (const path of skillCopies("release-work")) {
    const six = step(await read(path), 6);
    assert.match(six, /`bash scripts\/deploy\.sh`/, path);
    assert.match(six, /判定しない/, path);
    assert.match(six, /`databricks` をコマンドに直接書く/, path);
    assert.match(six, /Bundle の配備をそれらで包まない/, path);
    // Bundle を使わない製品の承認済みの SDK・スクリプトの配備は、中身を読んで dev だけと確かめ、dev 以外は人が行う。
    assert.match(six, /実行する前に中身を読んで配備先が dev だけであることを確かめる/, path);
    assert.match(six, /dev 以外へ向くものは人が行う/, path);
  }
});

test("AGENTS.md と build-work は、スクリプトの中身を読み接続先を引数で固定する旨を書く", async () => {
  const agents = await read("AGENTS.md");
  assert.ok(agents.split(/\r?\n/).length <= 140, "AGENTS.md が 140 行を超えた");
  for (const path of ["AGENTS.md", ...skillCopies("build-work")]) {
    const text = await read(path);
    const line = text.split(/\r?\n/).find(item => item.includes("実行する前に中身を読"));
    assert.ok(line, path + " に「実行する前に中身を読む」が無い");
    assert.match(line, /引数で/, path);
  }
});

test("deployment simulate の使い方の行は、実配備が release-work である旨を書く", async () => {
  const lines = (await read("tools/harness.mjs")).split(/\r?\n/).filter(line => /^\s+deployment simulate /.test(line));
  assert.equal(lines.length, 1, "使い方の deployment simulate の行が 1 行でない");
  assert.match(lines[0], /実配備/); assert.match(lines[0], /release-work/);
});
