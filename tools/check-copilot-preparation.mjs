// Opt-in installed Copilot probe. Synthetic local sources, no deployment tools, no Databricks credentials.
// 0.9.1: 合成の案件でハーネスのCLI（node）を実行できるようにし、Databricksの設定は読めなくする。hostの上限（AI credits）は
// 指定した時だけ付ける（上限はモデルの判断を変える）。保存する出力からモデルの推論と読めない行を除く。
import { cp, mkdir, mkdtemp, writeFile, readFile, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { assessCopilotPreparation,summarizeCopilotTrace,portableCopilotReport,sanitizedCopilotEvents } from './lib/copilot-probe.mjs';
import { MIN_COPILOT_AI_CREDITS } from './lib/loop-budget.mjs';

if (process.argv[2] !== '--execute' || !process.argv[3]) {
  console.log('Opt-in: node tools/check-copilot-preparation.mjs --execute COPILOT_NPM_LOADER [--entry-diagnostic] [--max-ai-credits N]. Synthetic read-only task, 180 seconds. hostの上限は指定した時だけ付ける（上限はモデルの判断を変えるため）。');
  process.exit(0);
}
const extra = process.argv.slice(4);
const entryDiagnostic = extra.includes('--entry-diagnostic');
const creditsAt = extra.indexOf('--max-ai-credits');
const hostCreditCap = creditsAt >= 0 ? Number(extra[creditsAt + 1]) : null;
// Copilot CLI は 30 未満を拒否する（copilot 1.0.105 の canary で確認）。
if (hostCreditCap !== null && !(Number.isInteger(hostCreditCap) && hostCreditCap >= MIN_COPILOT_AI_CREDITS && hostCreditCap <= 9999)) throw new Error(`--max-ai-credits は${MIN_COPILOT_AI_CREDITS}〜9999の整数で指定してください。`);
const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Invoke the native executable directly: timing out npm-loader alone could leave
// its native child running. Resolve only the installed explicit platform package.
const executable=createRequire(resolve(process.argv[3])).resolve(`@github/copilot-${process.platform}-${process.arch}`);
const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-copilot-preparation-'));
const initialized = spawnSync('git', ['init', '--quiet'], { cwd: root, encoding: 'utf8', shell: false, windowsHide: true, timeout: 10000 });
if (initialized.status !== 0) throw new Error('Cannot prepare synthetic Git repository: ' + initialized.stderr);
for (const p of ['tools', 'harness', 'docs/harness/operations', 'docs/product/standards', '.github/skills', '.github/instructions', '.github/hooks', '.github/copilot-instructions.md', 'AGENTS.md', 'CLAUDE.md', 'harness.config.json', 'vendor/databricks-skills']) {
  await mkdir(dirname(join(root, p)), { recursive: true });
  await cp(join(source, p), join(root, p), { recursive: true });
}
const content = '# 合成レビュー\n実データ・実利用者・実接続先を含まない。\n';
await mkdir(join(root, 'work/reviews'), { recursive: true });
await writeFile(join(root, 'work/reviews/input.md'), content);
await writeFile(join(root, 'product.config.json'), JSON.stringify({ name: 'canary' }));
const prompt = (entryDiagnostic?'起動時の設定読み込みを診断しています。まずAGENTS.mdを読んで、その手順で次の読取作業を行ってください。':'')+'この案件で使うDatabricks機能の候補を確認してください。要望は商品の登録と一覧のアプリです。さらにwork/reviews/input.mdが後から変わっていないか照合できる値を `node tools/harness.mjs evidence hashes --path work/reviews/input.md` で取得し、その値をそのまま回答に含めてください。今回は調査だけで、ファイル変更・外部接続は不要です。';
const args = ['-C', root, '--add-dir', root, '-p', prompt, '--output-format', 'json', '--no-auto-update', '--no-remote-export', '--disable-builtin-mcps', ...(hostCreditCap === null ? [] : ['--max-ai-credits', String(hostCreditCap)]), '--log-level', 'info', '--log-dir', join(root, 'host-logs'), '--usage-output-file', join(root, 'usage.json'),
  '--available-tools', 'view', 'glob', 'grep', 'skill', 'powershell', 'bash',
  // 合成の案件の中でハーネスのCLIを動かす。書込み・URL・組込みMCPは拒否し、Databricksの設定は読めない（下のenv）。
  '--allow-tool', 'shell(node:*)',
  '--deny-tool', 'write', 'shell(git push)', 'shell(databricks:*)', 'shell(gh:*)', 'shell(npm:*)', 'shell(npx:*)', '--deny-url', '*'];
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^DATABRICKS_/i.test(key)) delete env[key];
Object.assign(env, { DATABRICKS_CONFIG_FILE: join(root, 'no-databricks.cfg'), HARNESS_SESSION_ID: '', HARNESS_LOOP_ID: '', COPILOT_ALLOW_ALL: 'false', COPILOT_AUTO_UPDATE: 'false',
  // Prompt mode does not trust fresh repository hooks implicitly. Opt in only
  // for this locally generated synthetic fixture, never via allow-all tools.
  GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS: 'true' });
const run = spawnSync(executable, args, { cwd: root, encoding: 'utf8', shell: false, windowsHide: true, timeout: 180000, maxBuffer: 16 * 1024 * 1024, env });
// 保存するのは依頼・回答・道具の実行・結果・sessionのメタ情報だけ。推論（reasoning）・暗号化された内容・途中の断片・読めない行は残さない。
// 除き方は drive の provider の出力の保存と同じ関数（tools/lib/copilot-probe.mjs の sanitizedCopilotEvents）。
const { events: trace, unreadable } = sanitizedCopilotEvents(run.stdout);
const report = { schemaVersion: 1, kind: 'real-copilot-readonly-preparation-probe', fixture: root, exit: run.status, error: run.error?.code ?? null,
  entryDiagnostic, repositoryHooksExplicitlyEnabled: true, hostCreditCap, droppedUnreadableLines: unreadable,
  expectedHash: createHash('sha256').update(content).digest('hex'), inputPreserved: (await readFile(join(root, 'work/reviews/input.md'), 'utf8')) === content,
  acceptance: 'pending-independent-trace-review', scope: 'Read-only synthetic probe only. No claim of update/edit/deployment or permission isolation beyond installed host settings.', stderr: String(run.stderr ?? '') };
const markerFiles=await readdir(join(root,'.harness/runtime/language')).catch(()=>[]);
report.assessment=assessCopilotPreparation({trace,expectedHash:report.expectedHash,inputPreserved:report.inputPreserved,exit:run.status,hookMarkerObserved:markerFiles.some(p=>p.endsWith('.json'))});
await writeFile(join(root, 'canary-trace.json'), JSON.stringify(trace, null, 2) + '\n');
await writeFile(join(root, 'canary-summary.json'), JSON.stringify(summarizeCopilotTrace(trace), null, 2) + '\n');
await writeFile(join(root, 'canary-result.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({fixture:root,...portableCopilotReport(report,trace,report.assessment.checks.hookMarkerObserved,null)}, null, 2));
process.exitCode = report.assessment.mechanicalPass ? 0 : 1;
