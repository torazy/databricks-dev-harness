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

test("release-work の手順 2 は、運用手順書のリリース手順の段に従い、外れたら止めて直し、成功で確認済み・変えたら未確認に戻す流れを書く", async () => {
  for (const path of skillCopies("release-work")) {
    const two = step(await read(path), 2);
    // 運用手順書は既定の場所を示し、分けている・索引で別の場所を示している時はその文書を読む。
    assert.match(two, /既定は `docs\/product\/runbooks\/運用手順\.md`[^\n]*全体の索引で別の場所を示している時はその文書/, path);
    assert.match(two, /「リリース手順」の表/, path);
    // 段の担当: 本番は常に人。検証は決め事（役割 test の agentMayDeploy・deployBy）が許す時だけ AI が platform check の後に行い、許さない・決め事が無い時は人。
    assert.match(two, /本番の段は常に人が行う/, path);
    assert.match(two, /検証の段は[^\n]*`platform\.config\.json`[^\n]*役割 test[^\n]*`agentMayDeploy`・`deployBy` が AI の配備を許す時だけ[^\n]*`platform check`[^\n]*の後に実行する/, path);
    assert.match(two, /許さない時・決め事が無い時は、検証の段を人の段として扱う/, path);
    // 初めての試行（コマンドが未確定）は、手順 6 の決まりに沿ってたたき台を書き（未確認のまま）、AI が担当する段だけを AI が試す。人の段は実行しない。
    assert.match(two, /段のコマンドが「未確定」なら[^\n]*手順 6 の決まり[^\n]*たたき台を書き[^\n]*「未確認」のまま/, path);
    assert.match(two, /AI が担当する段だけを AI が試す/, path);
    assert.match(two, /人の段は人の手順として書き、AI は実行しない/, path);
    // 段の実行は bundle validate（手順 3）と platform check（手順 6）の後。これらは「違うコマンド」ではない。
    assert.match(two, /段の実行は、手順 3 の `bundle validate` と[^\n]*手順 6 の `platform check` の後に行う/, path);
    assert.match(two, /段のコマンドに含めてよく、「違うコマンド」に当たらない/, path);
    // 段のコマンドどおりに実行し、違うコマンドが要るなら実行せず止める。期待と違えば次の段へ進まず止める。
    assert.match(two, /段のコマンドどおりに実行/, path);
    assert.match(two, /違うコマンドが要ると分かったら[^\n]*実行せずに止める/, path);
    assert.match(two, /期待する確認と違ったら[^\n]*次の段へ進まずに止める/, path);
    // dev と AI に許された検証では段を直して（未確認のまま）やり直し、履歴を更新し、3 回を超えたら止める。人の段は直さず人に報告する。
    assert.match(two, /dev の段と AI に許された検証の段では[^\n]*手順書の段を直し[^\n]*未確認のまま/, path);
    assert.match(two, /直したら手順書の `updated` と「変更の履歴」を更新する/, path);
    assert.match(two, /同じ段のやり直しが 3 回を超えたら止めて人に報告する/, path);
    assert.match(two, /人の段では段を直さずに人に報告する/, path);
    assert.match(two, /人の段を AI が代わりに実行しない/, path);
    assert.match(two, /経路を変えて通さない/, path);
    // 成功した段は確認済み（日付・版・配備の記録）。確認済みの段を変えたら未確認に戻す。
    assert.match(two, /成功した段の「確認済み」に[^\n]*日付[^\n]*版（HEAD）[^\n]*配備の記録のパス/, path);
    assert.match(two, /確認済みの段を変えたら「未確認」に戻す/, path);
    assert.match(two, /確認済みでない段があれば[^\n]*利用者に示す/, path);
    assert.match(two, /リリース手順の節）を作ることを提案する/, path);
  }
});

test("release-work の手順 7 の記録の項目に、手順書の段・手順書の版・外れた点と直した点がある", async () => {
  for (const path of skillCopies("release-work")) {
    const seven = step(await read(path), 7);
    assert.match(seven, /^\s+- 手順書の段: [^\n]*R-2[^\n]*「手順書に無い」/m, path);
    assert.match(seven, /^\s+- 手順書の版: [^\n]*`updated`[^\n]*commit/m, path);
    assert.match(seven, /^\s+- 外れた点と直した点: [^\n]*「無し」/m, path);
  }
});

test("運用手順書の雛形に「リリース手順」の節と 7 列の表があり、変更の履歴より前に置く", async () => {
  const text = await read("harness/templates/product-runbooks.md");
  const lines = text.split(/\r?\n/);
  const section = lines.indexOf("## リリース手順"), history = lines.indexOf("## 変更の履歴");
  assert.ok(section >= 0, "「## リリース手順」の節がある");
  assert.ok(history > section, "変更の履歴より前に置く");
  const body = lines.slice(section, history);
  const cells = line => line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
  const header = body.findIndex(line => line.startsWith("| 段 |"));
  assert.ok(header >= 0, "表の見出しがある");
  const columns = ["段", "環境", "担当（AI／人）", "コマンド（databricks を直接）", "期待する確認", "戻し方", "確認済み（日付・版・配備の記録）"];
  assert.deepEqual(cells(body[header]), columns);
  assert.deepEqual(cells(body[header + 1]), columns.map(() => "---"));
  const rows = body.slice(header + 2).filter(line => line.startsWith("|")).map(cells);
  assert.deepEqual(rows.map(row => [row[0], row[1]]), [["R-1", "databricks-dev"], ["R-2", "databricks-test"], ["R-3", "production"]]);
  for (const row of rows) {
    assert.equal(row.length, 7, row[0]);
    assert.equal(row[6], "未確認", row[0]);
  }
  assert.match(rows[0][2], /AI/); assert.match(rows[1][2], /決め事|人/); assert.match(rows[2][2], /^人$/);
  // 説明の引用: databricks を直接書く・確認済みの条件（配備の記録）・変えたら未確認に戻す。
  const note = body.filter(line => line.startsWith(">")).join("\n");
  assert.match(note, /`databricks` を直接書き/);
  assert.match(note, /work\/evidence\/deployments\/<時刻>-<配備先>-outcome\.md/);
  assert.match(note, /確認済みの段を変えたら「未確認」に戻します/);
  // 担当: 本番は人。検証は決め事（役割 test の agentMayDeploy・deployBy）に従い、決め事が無ければ人。
  assert.match(note, /本番の段は人が行います/);
  assert.match(note, /検証の段は[^\n]*役割 test の `agentMayDeploy`・`deployBy` に従い、決め事が無ければ人が行います/);
});

test("環境設計の雛形の注記は、databricks-test の担当が決め事（役割 test の agentMayDeploy・deployBy）に従い、決め事が無ければ人である旨を書く", async () => {
  const text = await read("harness/templates/product-environments.md");
  assert.match(text, /^> databricks-test の操作の担当は[^\n]*役割 test の `agentMayDeploy`・`deployBy` に従い、決め事が無ければ人/m);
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
