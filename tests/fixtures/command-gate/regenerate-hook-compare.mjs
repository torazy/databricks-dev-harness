// 新旧の hook の比べ（tests/hook-compare.test.mjs）の固定の期待 hook-compare-base.json を作り直す。
// 関門を組み込む前に配っていた hook（以下、前の hook）のコードは配布物に無いので、比べの試験の中では計算せず、ここで一度だけ hook 全体を起動して記録する。
// 使い方: node tests/fixtures/command-gate/regenerate-hook-compare.mjs <前の hook の木（tools/agent-hook.mjs と tools/lib を含む）> [並べる数]
//   例: 前の hook の版の tools を git archive <その版> tools | tar -x -C <一時フォルダー> で取り出してから渡す。
//   出力の base と note は固定の値（tests/hook-compare.test.mjs が確かめる試験の期待値の材料）で、渡した木の版からは作らない。
// 入力:
// - deny-inputs.json（今の deny の試験の入力。commandViolation は案件でない場、productShellDenial は案件の場。unattended は drive の無人の印）。
// - hook-compare-forms.json（三者比べ・hook 比べの形）。
// それぞれをそのままの形と、前に PAD を付けて大きさの上限の外へ延ばした形で、前の hook 全体を一時のコピーで起動する（hook の時間切れと同じ 10 秒で打ち切る）。
// 出力: 前の hook が deny にした入力だけを { from, index, padded, hash } で書く（hash は入力の文字列の sha256 の先頭 16 字。元の一覧が変わったら試験が気づく）。
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PAD, buildEnvironment, envOf, payloadOf } from "./hook-compare-env.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
export const hashOf = text => createHash("sha256").update(text).digest("hex").slice(0, 16);

export async function compareCases() {
  const denyInputs = JSON.parse(await readFile(join(here, "deny-inputs.json"), "utf8"));
  const forms = JSON.parse(await readFile(join(here, "hook-compare-forms.json"), "utf8"));
  const cases = [];
  denyInputs.forEach((item, index) => cases.push({ from: "deny-inputs", index, shell: item.shell ?? "bash", command: item.text, env: item.fn === "productShellDenial" ? "product" : "plain", unattended: item.unattended ? "drive" : null }));
  forms.forEach((item, index) => cases.push({ from: "forms", index, shell: item.shell, command: item.command, env: item.product ? "product" : "plain", unattended: item.unattended ?? null, provider: item.provider ?? "claude" }));
  return cases.flatMap(item => [{ ...item, padded: false }, { ...item, padded: true }]);
}

function runHook(root, item) {
  const command = item.padded ? PAD(item.shell) + item.command : item.command;
  const provider = item.provider ?? "claude";
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(root, "tools/agent-hook.mjs"), "policy", "--provider", provider], { cwd: root, env: { ...process.env, ...envOf(item) } });
    let stdout = "";
    const timer = setTimeout(() => { child.kill(); done("timeout"); }, 10_000);
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.on("close", () => {
      clearTimeout(timer);
      const raw = stdout.trim();
      let output = {};
      try { output = raw ? JSON.parse(raw) : {}; } catch { output = {}; }
      done(output.permissionDecision ?? output.hookSpecificOutput?.permissionDecision ?? "none");
    });
    child.stdin.end(JSON.stringify(payloadOf({ shell: item.shell, provider }, command, root)));
  });
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const [baseTree, parallel = String(Math.min(12, Math.max(1, availableParallelism() - 1)))] = process.argv.slice(2);
  if (!baseTree) throw new Error("前の hook の木のパスを渡してください。");
  const cases = await compareCases();
  const slots = Number(parallel);
  const base = await mkdtemp(join(tmpdir(), "hook-compare-"));
  const roots = [];
  try {
    for (let slot = 0; slot < slots; slot += 1) {
      const pair = {};
      for (const name of ["plain", "product"]) { pair[name] = join(base, `${name}-${slot}`); await buildEnvironment(pair[name], name, resolve(baseTree)); }
      roots.push(pair);
    }
    const decisions = new Array(cases.length);
    let next = 0, finished = 0;
    await Promise.all(roots.map(async (pair) => {
      while (next < cases.length) {
        const at = next++;
        decisions[at] = await runHook(pair[cases[at].env], cases[at]);
        if (++finished % 500 === 0) console.error(`${finished} / ${cases.length}`);
      }
    }));
    const tally = {};
    cases.forEach((item, at) => { const key = `${item.from}${item.padded ? "（延ばした形）" : ""}: ${decisions[at]}`; tally[key] = (tally[key] ?? 0) + 1; });
    const denied = cases.filter((_, at) => decisions[at] === "deny").map(item => ({ from: item.from, index: item.index, padded: item.padded, hash: hashOf(item.command) }));
    const output = { base: "84ac860", note: "84ac860 の hook 全体が deny にした入力（regenerate-hook-compare.mjs が作る。手で直さない）", tally, cases: denied };
    await writeFile(join(here, "hook-compare-base.json"), `{\n  "base": ${JSON.stringify(output.base)},\n  "note": ${JSON.stringify(output.note)},\n  "tally": ${JSON.stringify(tally)},\n  "cases": [\n${denied.map(item => `    ${JSON.stringify(item)}`).join(",\n")}\n  ]\n}\n`);
    console.log(JSON.stringify(tally, null, 2));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}
