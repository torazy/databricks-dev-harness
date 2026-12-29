#!/usr/bin/env node
import { join, resolve } from "node:path";
import { assertUpdateProject, planLocalUpdate, applyUpdate } from "./lib/distribution.mjs";
import { exists, readJson } from "./lib/shared.mjs";
import { verifyUpdate, writeUpdateReport, failedVerification, verificationSummary, resolvePlanPath } from "./lib/update-verification.mjs";

// Intentionally independent of tools/harness.mjs's source-relative root.
// Never import modules, install packages or run migration scripts from --source.
function parse(args) {
  const [command, ...rest] = args;
  if (["--help", "help"].includes(command) && !rest.length) return { command: "help" };
  const allowed = command === "plan" ? ["source", "target"] : command === "apply" ? ["plan", "target", "yes"] : command === "verify" ? ["plan", "target"] : [];
  if (!allowed.length) throw new Error("plan、apply、verify のいずれかを指定してください。--help で手順を表示します。");
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i].startsWith("--") ? rest[i].slice(2) : "";
    if (!allowed.includes(key) || Object.hasOwn(options, key)) throw new Error(`未知または重複した引数: ${rest[i]}`);
    if (key === "yes") options.yes = true;
    else {
      if (!rest[i + 1] || rest[i + 1].startsWith("--")) throw new Error(`--${key} に値が必要です。`);
      options[key] = rest[++i];
    }
  }
  if (command === "apply" && options.yes !== true) throw new Error("計画と書込み停止を確認した後に --yes で適用してください。");
  if (command === "verify" && !options.plan) throw new Error("verify には --plan（apply 済みの計画の path）が必要です。");
  return { command, options };
}

// 更新後検査とレポート。apply の成功後、lock の外で行う。不合格でも apply は取り消さず、終了コード 3 で知らせる。
// 検査自体が例外で止まった時も apply の成功は維持し、「検査を実行できなかった」とレポートに残して終了コード 3。
async function verifyAndReport(target, plan, result) {
  let verification;
  try { verification = await verifyUpdate(target, { plan, result }); }
  catch (error) { verification = failedVerification(plan, error); }
  let paths = null;
  try { paths = await writeUpdateReport(target, verification); }
  catch (error) { verification = { ...verification, overall: "fail", error: `${verification.error ? `${verification.error}; ` : ""}レポートを書けなかった: ${error.message}` }; }
  return { verification, summary: verificationSummary(verification, paths), exitCode: verification.overall === "fail" ? 3 : 0 };
}

try {
  const { command, options } = parse(process.argv.slice(2));
  if (command === "help") {
    console.log(`取得したハーネスの実行器を案件に向けて使う（Node.js 22以上。LOCAL_FOLDER は取得したハーネスのフォルダー）:
node LOCAL_FOLDER/tools/update-harness.mjs plan --source LOCAL_FOLDER --target PROJECT_FOLDER
node LOCAL_FOLDER/tools/update-harness.mjs apply --plan .harness/updates/PLAN.json --yes --target PROJECT_FOLDER
node tools/update-harness.mjs verify --plan .harness/updates/PLAN.json   # apply 済みの計画から更新後検査とレポートを作り直す
案件の中の実行器では計画・適用をしない（新しい版で増えた管理対象を知らず、計画で止まる）。verify は案件のルートで、更新後の案件の中の実行器でよい。--target を省くと今のフォルダーが対象。
既定は計画のみ。案件固有ファイルは常に保持し、競合は停止します。
apply前に他の書込みを止め、計画・削除・手動移行を確認してください。
apply の成功後に更新後検査（hook・skill の生成物・記録・構造検査・進行中の工程・試験の実行可否）を行い、
レポートを work/evidence/harness-updates/<更新ID>.md と .json に書きます。結果は pass / fail / not-run の 3 値の助言で、
不合格でも apply は取り消しません。終了コード: 0=成功（not-run はあり得る）、3=更新は成功したが検査に不合格、1=計画の競合、2=停止。
ファイル更新後も案件試験と独立レビューが必要です。GitHub/Databricks操作は行いません。`);
  } else {
    const target = resolve(options.target ?? process.cwd());
    if (command === "plan") {
      // 更新元の相対pathは、実行した場所から解決する（取得したハーネスのフォルダーで --source . --target 案件 と書く使い方）。
      const plan = await planLocalUpdate(target, { source: options.source === undefined ? undefined : resolve(String(options.source)), quiet: true });
      console.log(JSON.stringify({ status: plan.canApply ? "計画済み" : "競合のため停止", target, fromVersion: plan.contract.fromVersion, toVersion: plan.contract.toVersion, source: plan.contract.sourceSelection, plan: plan.path, canApply: plan.canApply, counts: plan.contract.operations.reduce((counts, op) => ({ ...counts, [op.action]: (counts[op.action] ?? 0) + 1 }), {}), conflicts: plan.conflicts, migrations: plan.migrations, next: "管理ファイルは未変更。計画と手動移行を確認し、書込み停止後にapply。競合は自動上書きしません。" }, null, 2));
      if (!plan.canApply) process.exitCode = 1;
    } else if (command === "apply") {
      await assertUpdateProject(target);
      const result = await applyUpdate(target, { plan: options.plan, yes: true, quiet: true });
      // ここから先は apply の外。計画は apply が検証済みのものを読み直す（lock は解放済み）。
      let plan = null;
      try { plan = await readJson(resolvePlanPath(target, options.plan)); } catch { plan = null; }
      const { summary, exitCode } = plan
        ? await verifyAndReport(target, plan, result)
        : { summary: { overall: "fail", reportPath: null, jsonPath: null, error: "適用した計画を読み直せなかったため検査を実行できなかった。verify --plan で後から検査できます。", checks: [] }, exitCode: 3 };
      console.log(JSON.stringify({ ...result, status: "ファイル更新・hash確認済み", target, verification: summary, next: summary.overall === "fail" ? "更新は済みましたが検査に不合格があります。レポートの不合格・未確認を読み、原因を直してから開発を再開してください。受入完了・配備ではありません。" : "更新レポートの未確認の事項と「開発者がすべきこと」を確かめ、案件試験と独立レビュー後に開発を再開してください。受入完了・配備ではありません。" }, null, 2));
      if (exitCode) process.exitCode = exitCode;
    } else {
      await assertUpdateProject(target);
      const planPath = resolvePlanPath(target, options.plan);
      if (!(await exists(planPath))) throw new Error(`計画が見つかりません: ${options.plan}`);
      let plan;
      try { plan = await readJson(planPath); } catch { throw new Error(`計画を JSON として読めません: ${options.plan}`); }
      if (plan.schemaVersion !== 1 || !/^update-[a-zA-Z0-9-]+$/.test(plan.contract?.id ?? "") || resolve(plan.contract.targetRoot ?? "") !== target) throw new Error("計画がこの案件のものではありません。");
      const journalPath = join(target, ".harness/backups", plan.contract.id, "recovery.json");
      const journal = (await exists(journalPath)) ? await readJson(journalPath) : null;
      if (journal?.status !== "applied") throw new Error(`計画 ${plan.contract.id} は未適用です（backup の recovery.json が ${journal ? journal.status : "無い"}）。apply 済みの計画だけ検査できます。`);
      const result = { status: "applied", version: plan.contract.toVersion, backupPath: `.harness/backups/${plan.contract.id}`, changedFiles: journal.operations?.length ?? 0, deletedFiles: (journal.operations ?? []).filter((item) => item.action === "delete").map((item) => item.path) };
      const { summary, exitCode } = await verifyAndReport(target, plan, result);
      console.log(JSON.stringify({ status: "検査済み（更新は変更していません）", target, updateId: plan.contract.id, fromVersion: plan.contract.fromVersion, toVersion: plan.contract.toVersion, verification: summary, next: "レポートの不合格・未確認と「開発者がすべきこと」を確かめてから開発を再開してください。" }, null, 2));
      if (exitCode) process.exitCode = exitCode;
    }
  }
} catch (error) {
  console.error(`更新を停止しました: ${error.message}`);
  process.exitCode = 2;
}
