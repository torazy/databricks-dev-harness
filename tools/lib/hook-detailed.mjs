// hook の細かい判定（tools/agent-hook.mjs から呼ぶ 1 つの関数）。
// 判定の中身: commandViolation（シェルのコマンドと SQL）・自律ループの基盤の決め事の変更・配備前の確認の照合・productShellDenial（案件の管理ファイル）。
// 関門（command-gate.mjs）と、この判定の両方をかけて厳しい方を採る（deny > ask > none。hook-policy.mjs の policyDecision）。
// - 大きさの上限の内側は、同じ process でこの関数を呼ぶ（detailedJudgment）。
// - 上限の外は、同じ関数を worker_threads で走らせ、締め切り（DETAILED_DEADLINE_MS）を過ぎたら止める（detailedWithin）。
//   締め切りを過ぎた時は hook-policy.mjs が deny にする（今までの hook が時間切れで通してしまうより厳しい）。
// 配備の記録は書かない（照合した結果 deployment を返し、hook-policy.mjs が全部の判定の後で、最終が通す時だけ書く）。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { isProduct, productShellDenial } from "./edit-records.mjs";
import { commandViolation, commandsMentionDatabricks, deploymentIntents, platformRuleChange, pnpmWorkspacePackages, scriptsMentionDatabricks, DATABRICKS_WORD, UNATTENDED_DENY_DEFAULT } from "./command-policy.mjs";
import { readAgentDefinitions } from "./agent-definitions.mjs";
import { loadPlatformRules, targetDecision, verifyDeployment, bundleLocator, PLATFORM_REASON } from "./platform.mjs";

// 上限の外の入力で、細かい判定を待つ時間（worker の起動を含む）。hook 全体を 5 秒（hook の 10 秒の時間切れの半分）の内に収めるため、
// 起動と関門の時間を引いて残す。上限のすぐ内側の重い形（tests/hook-gate.test.mjs）がこの PC で 2.5 秒以内なので、同じ値にした。
// この締め切りの外側に、判定の全体の時間の予算（hook-policy.mjs の POLICY_BUDGET_MS、6 秒）がある。
export const DETAILED_DEADLINE_MS = 2500;
export const SHELL_TOOL = /bash|powershell|terminal|execute|exec|shell/;

// SQLを実行するツール（名前に sql・statement を含むもの、DatabricksのSQLの問合せ）。Web検索などの query はSQLとして見ない。
export const sqlTool = (tool) => /(?:^|[_\-.])(?:sql|statement|statements)(?:$|[_\-.])|execute_?sql|run_?sql|sql_?query|execute_?statement|databricks.*(?:query|sql)/i.test(tool) && !/search|fetch|web|grep|glob/i.test(tool);

// 基盤の決め事（platform.config.json）を読み、判定の部品へ渡す形にする。読めない時は「決め事あり・判定不能」として本番扱い。
async function platformContext(root) {
  const loaded = await loadPlatformRules(root).catch((error) => ({ status: "invalid", rules: null, errors: [error.message] }));
  return { ...loaded, targetDecision, reasons: PLATFORM_REASON };
}

// package.json の scripts の読み手（command-policy の readScripts）。無い → absent、JSONとして読めない・フォルダーなど → invalid（スクリプトの実行を止める）。
// absent の時に親へさかのぼるのは command-policy の側（npm と同じく最初に見つかった package.json を使う）。
function packageScriptsReader() {
  const cache = new Map();
  return (directory) => {
    const path = join(String(directory), "package.json");
    if (cache.has(path)) return cache.get(path);
    let loaded;
    if (!existsSync(path)) loaded = { status: "absent" };
    else {
      try {
        const value = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));
        if (!value || typeof value !== "object" || Array.isArray(value)) loaded = { status: "invalid" };
        else if (value.scripts !== undefined && (!value.scripts || typeof value.scripts !== "object" || Array.isArray(value.scripts))) loaded = { status: "invalid" };
        // name・workspaces は workspace の旗の行き先を引くのに使う。
        else loaded = { status: "ok", scripts: value.scripts ?? {}, name: value.name, workspaces: value.workspaces };
      } catch { loaded = { status: "invalid" }; }
    }
    cache.set(path, loaded);
    return loaded;
  };
}
// pnpm-workspace.yaml の packages の読み手（command-policy の readPnpmWorkspace）。無い → absent、読めない・読めない形 → invalid（workspace の旗を止める）。
function pnpmWorkspaceReader() {
  const cache = new Map();
  return (directory) => {
    const path = join(String(directory), "pnpm-workspace.yaml");
    if (!cache.has(path)) {
      let loaded;
      if (!existsSync(path)) loaded = { status: "absent" };
      else {
        try { const found = pnpmWorkspacePackages(readFileSync(path, "utf8")); loaded = found ? { status: "ok", packages: found } : { status: "invalid" }; }
        catch { loaded = { status: "invalid" }; }
      }
      cache.set(path, loaded);
    }
    return cache.get(path);
  };
}
// フォルダーの中のフォルダーの名前の読み手（command-policy の listDirectories。workspaces の宣言の apps/* を広げる）。
// 無い場所は空、読めなければ null（宣言を確かめられないとして workspace の旗を止める）。
function directoryLister() {
  const cache = new Map();
  return (directory) => {
    const key = String(directory);
    if (!cache.has(key)) {
      let names;
      try { names = readdirSync(key, { withFileTypes: true }).filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name); }
      catch (error) { names = error?.code === "ENOENT" || error?.code === "ENOTDIR" ? [] : null; }
      cache.set(key, names);
    }
    return cache.get(key);
  };
}
// cd の行き先が存在するフォルダーかの確かめ手（command-policy の isDirectory）。確かめられない（無い・ファイル・読めない）なら false。
// false の時、command-policy は cd が失敗した場合（元の場所）でも後ろのスクリプトを判定する。
function directoryChecker() {
  const cache = new Map();
  return (path) => {
    const key = String(path);
    if (!cache.has(key)) {
      let found = false;
      try { found = statSync(key).isDirectory(); } catch { found = false; }
      cache.set(key, found);
    }
    return cache.get(key);
  };
}

// 無人の drive の子（HARNESS_DRIVE_ID が空でない）では、無人起動の deny（git push・gh・databricks）を hook でも止める。
// Copilot の --deny-tool が複合・包んだ形（cd x; git push、bash -c "…"）で効くかは公式文書に記述が無いため、同じ一覧を hook の分解で二重に守る。
// 一覧は既定と harness/agents/*.md の unattended-deny の和。worktree の中で定義を書き換えても弱まらないよう既定を必ず含め、読めない・壊れていても既定で止める。
function unattendedDenyList(root, env) {
  if (!env.HARNESS_DRIVE_ID) return null;
  const prefixes = new Set(UNATTENDED_DENY_DEFAULT);
  try {
    for (const definition of readAgentDefinitions(join(root, "harness/agents"))) for (const prefix of definition.unattendedDeny) prefixes.add(prefix);
  } catch { /* 読めない時は既定だけで止める */ }
  return [...prefixes];
}

// 細かい判定。request: { command, shells, tool, args（sql の問合せを含むツールの引数）, cwd, input（hook の入力。productShellDenial の作業の場所）,
// env（HARNESS_LOOP_ID・HARNESS_DRIVE_ID だけ）, gateSilent（関門が入力の全体に何も言わない時だけ true） }。
// 返す値: { violation（commandViolation・自律ループ・配備の照合の deny の理由）, shellDenial（productShellDenial の deny の理由。violation がある時は調べない）,
// shellLinked（シェルの書込み先のうち、別の名前から同じ中身を指すファイル（hardlink）の最初の物。無ければ null。hook-policy.mjs が対話は ask・無人は deny にする）,
// deployment（照合した配備。記録は書かない）, warnings（ハーネス本体で判定できなかった時の警告） }。
// 判定できない時: 開発中プロジェクトでは止め（理由の文）、ハーネス本体では警告して続ける（今までの hook と同じ）。
export async function detailedJudgment(root, { command = "", shells, tool = "", args = {}, cwd, input = {}, env = {}, gateSilent = false }) {
  const result = { violation: null, shellDenial: null, shellLinked: null, deployment: [], warnings: [] };
  // コマンドを「どのプログラムに何を渡すか」に分けてから、プログラムごとの規則で判定する（tools/lib/command-policy.mjs）。
  // 行の継続・引用符・コメント・グループ・パイプ・入れ子のシェル・環境変数の代入を扱い、検索やコミットの文言の中の文字列では止めない。
  try {
    const place = typeof cwd === "string" ? cwd : root;
    // package.json のスクリプト（npm run deploy など）の中身を判定するための読み手。1回の判定の中で同じ場所は1回だけ読む。
    // package.json の無い場所では親へさかのぼって読み、行き先を確かめられない cd の後は元の場所でも判定する。
    const readScripts = packageScriptsReader();
    const isDirectory = directoryChecker();
    // workspace の旗（npm -w・pnpm --filter・yarn workspace など）の行き先を、workspaces の宣言から引くための読み手。
    const readPnpmWorkspace = pnpmWorkspaceReader(), listDirectories = directoryLister();
    const options = { cwd: place, root, readScripts, isDirectory, readPnpmWorkspace, listDirectories, gateSilent };
    // 基盤の決め事（platform.config.json）。databricks を含むコマンドか、分解したコマンド（d\atabricks なども）か、展開したスクリプトの中身に databricks がある時に読み、配備・実行・クラスターの起動の判定に使う。
    const platform = command && (DATABRICKS_WORD.test(command) || shells.some((shell) => commandsMentionDatabricks(command, { shell }) || scriptsMentionDatabricks(command, { shell, ...options }))) ? await platformContext(root) : null;
    const unattendedDeny = unattendedDenyList(root, env);
    result.violation = (command ? shells.map((shell) => commandViolation(command, { ...options, shell, platform, unattendedDeny })).find(Boolean) ?? null : null) ??
      (sqlTool(tool) ? commandViolation([args.query, args.sql, args.statement].filter((value) => typeof value === "string").join(";\n"), { sql: true }) : null);
    // 自律ループは基盤の決め事を作成・変更できない（利用者の判断の記録を伴うハーネス保守として、ループの外で行う）。
    if (!result.violation && command && env.HARNESS_LOOP_ID && (shells.some((shell) => platformRuleChange(command, { shell })) || /harness\.mjs["']?\s+platform\s+(?:init|update|import)\b/i.test(command))) result.violation = "自律ループは基盤の決め事（platform.config.json）を作成・変更できません。利用者の判断の記録を伴うハーネス保守として、ループの外で行ってください。";
    // 決め事がある案件: コマンドを渡すすべてのツールで、配備前の確認の記録を照合する。配備の記録は全部の判定の後で書く（hook-policy.mjs）。
    // 直接の配備には、配備を起こす場所（cd の行き先か cwd）から決めた Bundle の場所を付け、入れ子の Bundle はその場所の確認で照合する。
    if (!result.violation && command && platform?.status === "ok") {
      const bundleOf = bundleLocator(root);
      const intents = shells.map((shell) => deploymentIntents(command, { shell, ...options, bundleOf }));
      const unique = [...new Map(intents.flatMap((item) => item.direct).map((item) => [JSON.stringify(item), item])).values()];
      const checked = await verifyDeployment(root, { platform, contexts: unique, wrapped: intents.some((item) => item.wrapped) });
      if (checked.deny) result.violation = checked.deny;
      else result.deployment = checked.verified;
    }
  } catch (error) {
    if (await isProduct(root).catch(() => true)) result.violation = "コマンドを判定できないため止めました: " + error.message;
    else result.warnings.push("hookの判定で内部エラー（ハーネス本体のため続行）: " + error.message);
  }
  if (result.violation || !command || !SHELL_TOOL.test(tool)) return result;
  // シェルから安全装置・管理記録へ書き込む操作も止める（任意のスクリプト内の書込みまでは判定しない）。
  // cd の行き先が存在するフォルダーと確かめられない時は、cd が失敗した場合（元の場所）も判定する（command-policy と同じ確かめ手）。
  try {
    const isDirectory = directoryChecker();
    // 止めない書込み先のうち hardlink の物は linked に集める（どのシェルの読み方で見つかっても確認に回す）。
    const linked = [];
    for (const shell of shells) { result.shellDenial = await productShellDenial(root, command, input, shell, { isDirectory, linked }); if (result.shellDenial) break; }
    result.shellLinked = linked[0] ?? null;
  } catch (error) {
    // 開発中プロジェクトでは安全側に止める。ハーネス本体の保守中は、書きかけのコードで全ツールが止まらないよう警告して続行する。
    if (await isProduct(root).catch(() => true)) result.shellDenial = "編集対象を確認できないため止めました: " + error.message;
    else result.warnings.push("hookの内部エラー（ハーネス本体のため続行）: " + error.message);
  }
  return result;
}

// 同じ detailedJudgment を worker_threads で走らせ、deadline（ミリ秒。worker の起動を含む）を過ぎたら止める。
// 返す値: detailedJudgment の結果、締め切りを過ぎた時は { timedOut: true }、worker が落ちた時は { error: 理由 }。
export function detailedWithin(root, request, deadline = DETAILED_DEADLINE_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(new URL(import.meta.url), { workerData: { hookDetailed: true, root, request } });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      resolve(value);
    };
    const timer = setTimeout(() => finish({ timedOut: true }), deadline);
    worker.on("message", (message) => finish(message?.error ? { error: message.error } : message));
    worker.on("error", (error) => finish({ error: error?.message ?? String(error) }));
    worker.on("exit", (code) => finish({ error: `細かい判定の worker が結果を返さずに終わりました（終了コード ${code}）` }));
  });
}

// worker の入口（detailedWithin が起こした時だけ走る）。
if (!isMainThread && workerData?.hookDetailed) {
  try { parentPort.postMessage(await detailedJudgment(workerData.root, workerData.request)); }
  catch (error) { parentPort.postMessage({ error: error?.message ?? String(error) }); }
}
