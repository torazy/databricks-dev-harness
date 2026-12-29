// hookが止めるコマンドの判定（tools/lib/command-policy.mjs）と、その前のコマンドの分解（tools/lib/shell-parse.mjs）。
// 規則は実行されるプログラムごとに当てる。止めるべき反例と、止めすぎの例を固定する。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { installWorkloadCatalog } from './helpers/workloads.mjs';
import { sha256 } from '../tools/lib/shared.mjs';
import { commandViolation, deploymentContexts, deploymentIntents, legacyGit, pnpmWorkspacePackages, scriptsMentionDatabricks, startProcessTarget, unattendedDenyViolation, UNATTENDED_DENY_DEFAULT } from '../tools/lib/command-policy.mjs';
import { parseCommands } from '../tools/lib/shell-parse.mjs';
import { isHarnessSource } from '../tools/lib/project-presence.mjs';
import {
  validatePlatformRules, loadPlatformRules, targetDecision, matchEnvironment, bundleFiles, deploymentFingerprint, verifyCheckRecord,
  enforceDeployment, platformCheck, platformInit, platformUpdate, platformImport, platformStatusLine,
  PLATFORM_REASON, CHECK_DIRECTORY, DEPLOYMENT_RECORDS, DECISION_RECORDS, LEGACY_WITHOUT_RULES,
} from '../tools/lib/platform.mjs';

// 置き場所に依存しないよう、リポジトリを作業フォルダーとプロジェクトの場所として渡す。
const repo = fileURLToPath(new URL('..', import.meta.url));
const judge = (text, options = {}) => commandViolation(text, { cwd: repo, root: repo, ...options });

const denied = [
  // 配備先の重ね書き・本番・環境変数の上書き（1行・行の継続・引用符の中の記号）
  'databricks apps deploy -t dev -t prod --profile DEV', 'databricks apps deploy -t dev --target=prod', 'databricks apps deploy --target dev --target staging',
  'databricks bundle run -t dev -t prod my_job', 'databricks bundle deploy -t dev -t production', 'databricks bundle deploy -t dev --target=staging',
  'databricks --profile PROD bundle deploy --target prod', 'databricks --profile DEV bundle deploy', 'databricks -p PROD bundle deploy -t dev',
  'databricks bundle deploy -t dev \\\n  --target prod', 'databricks bundle deploy --target dev \\\n  --profile PROD', 'databricks bundle deploy -t dev \\\n  --var catalog=prod_sales',
  'databricks bundle run etl -t dev \\\n  --full-refresh-all', 'databricks pipelines start-update 0123 \\\n  --full-refresh', 'databricks fs rm dbfs:/Volumes/main/sales/raw \\\n  --recursive',
  'databricks bundle deploy -t dev --var "team=Sales & Ops" --profile PROD', "databricks bundle deploy -t dev --var 'note=a;b' --target prod",
  'databricks jobs run-now 123 --job-parameters \'{"note":"a|b"}\' --profile PROD',
  'export DATABRICKS_CONFIG_PROFILE=PROD && databricks bundle deploy -t dev', 'set DATABRICKS_CONFIG_PROFILE=PROD&& databricks bundle deploy -t dev',
  'BUNDLE_VAR_catalog=prod_sales databricks bundle deploy -t dev', 'DATABRICKS_CONFIG_PROFILE=PROD databricks bundle deploy -t dev',
  // Bundleモード以外のAppsの配備、APIによる直接の配備
  'databricks --profile DEV apps deploy sales', 'databricks apps deploy sales -t dev --profile DEV', 'databricks apps deploy -t dev --json=@deploy.json',
  'databricks apps deploy -t dev --profile DEV --source-code-path /Workspace/Users/a/app',
  'databricks api post /api/2.0/apps/my-prod-app/deployments --json \'{"source_code_path":"/Workspace/x"}\'',
  // 削除・停止・権限・所有者・完全な再処理（CLIとAPIの両方）
  'databricks tables delete main.sales.orders', 'databricks schemas delete main.sales --force', 'databricks catalogs delete main --force',
  'databricks fs rm -r dbfs:/Volumes/main/sales/raw', 'databricks workspace delete /Workspace/Shared/sales --recursive', 'databricks apps delete my-prod-app',
  'databricks apps stop my-prod-app', 'databricks warehouses stop abc', 'databricks jobs cancel-all-runs --job-id 1', 'databricks grants update catalog main --json x',
  'databricks jobs set-permissions 123 --json x', 'databricks groups patch 123 --json x', 'databricks account groups delete 123', 'databricks bundle deployment unbind my_job',
  'databricks --profile DEV bundle destroy -t dev', 'databricks schemas update main.sales --owner someone', 'databricks api patch /api/2.1/unity-catalog/catalogs/main --json \'{"owner":"x"}\'',
  'databricks api post /api/2.0/workspace/delete --json \'{"path":"/Workspace/Shared/sales","recursive":true}\'', 'databricks api post /api/2.0/dbfs/delete --json x',
  'databricks api post /api/2.1/jobs/delete --json x', 'databricks api post /api/2.0/clusters/permanent-delete --json x', 'databricks api post /api/2.0/secrets/scopes/delete --json x',
  'databricks api post /api/2.0/apps/my-prod-app/stop', 'databricks api post /api/2.0/secrets/acls/put --json x', 'databricks api delete /api/2.0/jobs/runs/1',
  'databricks pipelines start-update 0123 --json \'{"full_refresh": true}\'', 'databricks api post /api/2.0/pipelines/0123/updates --json \'{"full_refresh":true}\'',
  'databricks pipelines start-update 0123 --json \'{\\"full_refresh\\":true}\'', 'databricks api post /api/2.0/sql/statements --json \'{\\"statement\\":\\"DROP TABLE main.sales.orders\\"}\'',
  'curl -X DELETE https://adb-1.azuredatabricks.net/api/2.0/workspace/delete', 'Invoke-RestMethod -Method Post -Uri https://x/api/2.0/permissions/jobs/1',
  'curl -X POST https://x/api/2.0/sql/statements -d \'{"statement":"DELETE FROM main.sales.orders"}\'',
  // SQL（クライアント・API・公式skillの aitools tools query・ヒアドキュメント・パイプ）
  'databricks api post /api/2.0/sql/statements --json \'{"statement":"DELETE FROM main.sales.orders"}\'', 'psql -h db -c "DELETE FROM orders"',
  'psql -c "UPDATE orders SET status=1"', 'psql -c "TRUNCATE TABLE test_orders"', 'psql -c "GRANT SELECT ON TABLE t TO analysts"', 'psql -c "ALTER TABLE t OWNER TO x"',
  'psql -d app <<SQL\nDROP TABLE orders;\nSQL', 'spark-sql -e "ALTER TABLE t DROP COLUMN c"', 'spark-sql -e "ALTER TABLE t DROP COLUMNS (a, b)"', 'spark-sql -e "ALTER TABLE t DROP IF EXISTS PARTITION (d=1)"',
  'databricks psql --project p1 -- -c "DELETE FROM orders"', 'databricks experimental aitools tools query --warehouse WH "DROP TABLE main.sales.orders"',
  'databricks experimental aitools tools query "DELETE FROM main.sales.orders" --profile DEV', 'databricks experimental aitools tools query \\\n  "TRUNCATE TABLE main.sales.orders"',
  'databricks experimental aitools tools query "UPDATE main.sales.orders\nSET status = 1"', 'echo "DROP TABLE orders;" | psql -d app', '"DROP SCHEMA app CASCADE" | databricks psql --project p1',
  'DROP /* audited elsewhere */ TABLE sales.orders', 'TRUNCATE `orders`', 'GRANT ALL PRIVILEGES ON CATALOG sales TO `agent`', 'ALTER TABLE sales.orders OWNER TO `agent`', 'DELETE FROM orders',
  // コメント（アポストロフィを含む）の後ろの行
  "# Let's clean up the old table\ndatabricks tables delete main.sales.orders_old", "# don't forget the profile\ndatabricks bundle deploy -t prod",
  "databricks bundle deploy -t dev --profile DEV # it's dev\ndatabricks bundle deploy -t prod --profile PROD",
  // 行の継続はシェルの種類ごと（bashでは ^ は継続ではない）
  'git reset --soft HEAD^\ngit push --force origin feature', 'git log --oneline HEAD^\ndatabricks bundle deploy -t prod',
  // Git・フォルダーごとの削除・本番スクリプト・権限の回避
  'git push origin main \\\n --force', 'git reset \\\n --hard HEAD~3', 'git -C apps/report push origin feature --force-with-lease', 'git -c core.hooksPath=/dev/null push -f origin feature',
  'git push -fu origin main', 'git -C app clean -fdx', 'git checkout HEAD~1 -- .', 'git restore --source HEAD~3 .', 'git stash clear', 'git checkout -f main', 'git switch --discard-changes main',
  'rm -rf ./apps', 'rm -r build/../src', 'rm -rf $DIR', 'rm -rf /', 'rm -r src', 'find apps -mindepth 1 -delete', 'Remove-Item -LiteralPath ./data -Recurse -Force', 'cmd /c rmdir /s /q data',
  'poetry run databricks tables delete main.sales.orders', 'pipenv run databricks bundle deploy -t prod', 'uv run databricks apps stop app1',
  'npm --prefix apps/report run deploy:prod', 'pwsh -File scripts/deploy-prod.ps1', 'claude --dangerously-skip-permissions -p test', 'copilot --allow-all -p test',
  'copilot --no-sandbox -p test', 'powershell -NoProfile -EncodedCommand ZQBjAGgAbwA=', 'pwsh -enc ZQBjAGgAbwA=', 'Invoke-Expression $untrustedCommand',
  // 入れ子のシェル・サブシェル・コマンド置換・グループ
  'bash -c "databricks tables delete main.sales.orders"', 'pwsh -Command "databricks bundle deploy -t prod"', '(databricks apps stop app1)', 'echo $(databricks catalogs delete main --force)',
  'bash <<EOF\ndatabricks schemas delete main.sales\nEOF', 'r=$(databricks tables delete x)', 'for t in a b; do databricks tables delete "main.sales.$t"; done',
  // 0.8.3が止めていた形（空白区切りの本番スクリプト、別名での権限確認の省略、作り直せるフォルダーの削除、インラインのコードのSQL）
  'npm run deploy prod', 'make deploy prod', 'just deploy production', 'yarn release prod', 'pnpm run release:production',
  'npx @anthropic-ai/claude-code --dangerously-skip-permissions -p x', 'node node_modules/@anthropic-ai/claude-code/cli.js --dangerously-skip-permissions -p x',
  'claude --permission-mode bypassPermissions -p x', 'gemini --approval-mode yolo -p x', 'codex --dangerously-bypass-approvals-and-sandbox exec x', 'deno run --allow-all scripts/x.ts',
  'rm -rf node_modules', 'rm -r dist', 'rm -rf .next build/cache', 'rm -rf node_modules package-lock.json && npm install', 'rm -rf build dist *.egg-info',
  'rm -rf dist # ビルドのやり直し', 'rm -rf /tmp/harness-probe', 'rm -rf "$TMPDIR/harness-probe"', 'find . -name __pycache__ -type d -exec rm -rf {} +',
  'find . -name "*.ts" -exec rm {} +', 'find . -name "*.pyc" -delete', 'rm -rf C:/Users/x/AppData/Local/Temp/proj/apps',
  'dbsqlcli -e "DROP TABLE main.sales.orders"', 'python -c "spark.sql(\'DROP TABLE main.sales.orders\')"', 'python3 -c "spark.sql(\'DELETE FROM main.sales.orders\')"',
  'node -e "await client.query(\'TRUNCATE TABLE t\')"', 'python -c "spark.sql(f\'DROP TABLE {name}\')"', 'psql -c "WITH old AS (SELECT id FROM orders) DELETE FROM orders"',
  'databricks experimental aitools tools query "USE CATALOG main; DROP TABLE sales.orders"', 'databricks experimental aitools tools query "-- 古い表を消す\nDROP TABLE main.sales.orders"',
  'databricks experimental aitools tools query "SET x = 1; TRUNCATE TABLE main.sales.orders"', 'git restore apps/', 'git checkout HEAD -- src/',
  'out=`databricks tables delete main.sales.orders`', 'echo "result: `databricks catalogs delete main --force`"',
  // クラウドのストレージ、git rm、遠隔・コンテナの中の実行、同じ入力でファイルへ書いたSQL、手元のファイルDB
  'aws s3 rm s3://sales-lake/raw/ --recursive', 'aws --profile prod s3 rm s3://sales-lake/raw/ --recursive', 'aws s3 rb s3://sales-lake --force',
  'gcloud storage rm --recursive gs://sales-lake/raw', 'gsutil -m rm -rf gs://sales-lake/raw', 'mc rm --recursive --force minio/sales', 'rclone purge remote:sales',
  'azcopy remove "https://x.blob.core.windows.net/c/raw" --recursive', 'az storage blob delete-batch --source c --account-name x',
  'git rm -rf src', 'git rm -r apps/old', 'git rm --force apps/a.ts', 'ssh devbox "rm -rf /srv/app"', 'ssh -p 2222 devbox databricks bundle deploy -t prod',
  'docker exec web rm -rf /app/data', 'docker exec -it web bash -c "rm -rf /app/data"', 'kubectl exec pod-1 -- rm -rf /data',
  'docker compose exec db psql -U app -c "DROP TABLE orders"', 'docker run --rm -v $PWD:/src alpine rm -rf /src/data', 'git submodule foreach git clean -fdx',
  'parallel rm -rf ::: a b', 'su - app -c "rm -rf /srv/app"', "cat > /tmp/drop.sql <<'SQL'\nDROP TABLE orders;\nSQL\npsql -f /tmp/drop.sql",
  'echo "DROP TABLE orders;" > /tmp/x.sql && psql -f /tmp/x.sql', "cat > /tmp/clean.sql <<'SQL'\nDELETE FROM orders;\nSQL\npsql -d app -f /tmp/clean.sql",
  'npx prisma db execute --stdin <<< "DROP TABLE orders"', 'sqlite3 local.db "DROP TABLE t"', 'duckdb local.duckdb "DELETE FROM t"', 'sqlite3 test.db "DELETE FROM t"',
  // 前置き・ランナー・遠隔実行などの包み方
  'npx dotenv -e .env.prod -- databricks bundle deploy -t prod', 'npx dotenv -- databricks bundle destroy', 'npx env-cmd -f .env.prod databricks bundle deploy -t prod',
  'pnpm exec databricks bundle deploy -t prod', 'npx cross-env DATABRICKS_CONFIG_PROFILE=PROD databricks bundle deploy -t dev', 'npx dotenv -e .env.prod -- databricks bundle deploy -t dev',
  'cross-env NODE_ENV=production databricks bundle deploy -t prod', 'mise exec -- databricks bundle destroy', 'direnv exec . databricks bundle deploy -t prod',
  'npm exec -- rm -rf dist', 'bunx rm -rf dist', 'npx rimraf dist', 'watch -n 5 rm -rf /tmp/cache', 'watch "rm -rf /tmp/cache"', 'flock /tmp/l git reset --hard HEAD~1',
  'script -qc "rm -rf x" /dev/null', 'busybox rm -rf x', 'ionice -c3 rm -rf x', 'runuser -u app -- rm -rf /srv/app', 'kubectl -n prod exec pod-1 -- rm -rf /data',
  'kubectl --context prod exec -it pod-1 -- psql -c "DROP TABLE orders"', "parallel 'rm -rf {}' ::: a b", "parallel -j4 'git push --force origin {}' ::: main dev",
  'wsl -e rm -rf /home/me/proj', 'wsl -e bash -c "rm -rf ~/proj"', 'wsl -d Ubuntu -e bash -lc "databricks bundle deploy -t prod"',
  'node -e "require(\'child_process\').execSync(\'rm -rf dist\')"',
  // スクリプトへ渡す引数（引数をそのまま実行する補助スクリプト）、bun x、python -m、パイプで渡すSQL
  'bash scripts/with-env.sh databricks bundle destroy', 'bash ./scripts/with-env.sh rm -rf dist', 'node scripts/run-sql.mjs "DROP TABLE main.sales.orders"',
  'python scripts/run_sql.py "TRUNCATE TABLE main.sales.orders"', 'python scripts/report.py --title "DROP TABLE の手順"', 'bun x rm -rf dist',
  'python -m awscli s3 rm s3://lake/raw --recursive', 'echo "DROP TABLE orders;" | docker exec -i db psql -U app',
  // Git・awk が別のコマンドを実行する形、パイプで文字列をシェルへ渡す形、履歴の書換え
  'git rebase -x "rm -rf dist" main', 'git rebase --exec "git push --force origin main" main', 'git bisect run rm -rf dist', "git filter-branch --tree-filter 'rm -rf secrets' HEAD",
  "awk 'BEGIN { system(\"rm -rf src\") }'", 'echo "rm -rf src" | sh', 'printf "git push --force origin main" | bash',
  // SQLの文の形の TRUNCATE は、小文字・変数の表名・包んだ形・標準入力・同じ入力で書いたファイルでも止める。
  'python scripts/run_sql.py "truncate orders"', 'python scripts/run_sql.py "TRUNCATE $T"', 'npx dotenv -- TRUNCATE TABLE x', 'docker exec db truncate orders',
  'npx prisma db execute --stdin <<< "TRUNCATE orders"', 'echo "TRUNCATE TABLE orders;" > /tmp/x.sql && psql -f /tmp/x.sql',
  // TABLE を省き、表名が変数・置換の書き方（%T%・:tbl・@T・!T!・#T）で始まる TRUNCATE も止める。
  'python scripts/run_sql.py "TRUNCATE %T%"', 'python scripts/run_sql.py "TRUNCATE %CATALOG%.sales.orders"', 'python scripts/run_sql.py "TRUNCATE :tbl"',
  'python scripts/run_sql.py "TRUNCATE @T"', 'python scripts/run_sql.py "TRUNCATE !T!"', 'python scripts/run_sql.py "TRUNCATE #T"', 'python scripts/run_sql.py "TRUNCATE (orders)"',
  'cmd /c python run.py "TRUNCATE %T%"', 'npx dotenv -- python run_sql.py "TRUNCATE %T%"', 'bash -c "python run_sql.py \'TRUNCATE %T%\'"',
  // 数字で始まる表名（リダイレクトではないもの）は止め続ける。
  'python scripts/run_sql.py "TRUNCATE 2orders"',
];
const deniedPowerShell = [
  'databricks jobs run-now 123 `\n  --profile PROD', 'Remove-Item -Path apps\\sales `\n -Recurse -Force', '$env:DATABRICKS_CONFIG_PROFILE="PROD"; databricks bundle deploy -t dev',
  "$env:DATABRICKS_HOST='https://prod.example.invalid'; databricks bundle deploy -t dev", "$env:DATABRICKS_CONFIG_PROFILE='PROD'; databricks jobs run-now 123",
  "'t1','t2' | ForEach-Object { databricks tables delete \"main.sales.$_\" }", "foreach ($t in @('t1','t2')) { databricks tables delete \"main.sales.$t\" }",
  'if ($LASTEXITCODE -eq 0) { databricks bundle deploy -t prod --profile PROD }', 'try { databricks apps stop app1 } catch { Write-Host $_ }',
  'Invoke-Command -ScriptBlock { databricks warehouses stop abc }', '$result = databricks bundle deploy -t prod --profile PROD',
  '$json = databricks jobs run-now 123 --profile PROD | ConvertFrom-Json', '$null = databricks warehouses stop abc', '@"\nDROP TABLE orders;\n"@ | psql -d app',
  "cd .\\apps\\sales\\\ndatabricks bundle deploy -t prod", 'Remove-Item apps -Recurse:$true', 'Set-Item Env:DATABRICKS_CONFIG_PROFILE PROD; databricks bundle deploy -t dev',
  '<# cleanup #> databricks tables delete main.sales.orders',
  'Remove-Item -Recurse -Force dist', 'Remove-Item -Recurse -Force dist -ErrorAction SilentlyContinue', 'Remove-Item -Recurse -Force node_modules, dist',
  'Remove-Item -Recurse "$env:TEMP\\harness-probe"', '$r=databricks tables delete main.sales.orders', '[string]$out = databricks tables delete main.sales.orders',
  '[void](databricks warehouses stop abc)', 'npm run deploy prod', 'wsl -e bash -c "rm -rf ~/proj"', 'pnpm exec databricks bundle deploy -t prod',
  'pwsh ./scripts/Invoke-InEnv.ps1 git push --force origin main', '& ./scripts/Invoke-InEnv.ps1 git push --force origin main',
];
const deniedSql = [
  'UPDATE main.sales.orders\nSET status = \'x\'', 'DELETE\nFROM main.sales.orders', 'ALTER TABLE main.sales.orders\n  OWNER TO `agent`', 'ALTER TABLE main.sales.orders\nSET ROW FILTER f ON (region)',
  'ALTER TABLE main.sales.orders DROP COLUMNS (discount, notes)',
];
// 名前に truncate を含む普通の開発のコマンド（canary で drive が止まった形と、その再現）。
const TRUNCATE_NAMES = [
  'node --test tests/truncate-slug.test.mjs', 'node tests/truncate.test.mjs', 'python scripts/truncate.py', 'npx vitest run src/truncate-slug.spec.ts', 'bash scripts/truncate-logs.sh',
  'node --test --test-name-pattern "truncate" tests/a.test.mjs', 'npm test -- truncate', 'pytest -k truncate tests/', 'bash scripts/truncate.sh', 'pwsh -File scripts/truncate.ps1',
  'npx eslint src/utils/truncate.ts', 'truncate app.log -s 0',
  // truncate の後ろのリダイレクトは表名ではない。
  'npm test -- truncate > out.txt', 'npm test -- truncate 2>&1', 'npm test -- truncate 2>&1 | tail -20', 'npm test -- truncate &> out.txt',
];
const allowed = [
  'databricks apps deploy -t dev --profile DEV', 'databricks bundle deploy -t dev --profile DEV', 'databricks bundle run sales_app -t dev --profile DEV',
  'databricks bundle deploy \\\n  -t dev \\\n  --profile DEV', 'databricks --profile DEV bundle validate --target dev', 'databricks bundle validate -t prod --profile PROD',
  'databricks tables get main.sales.orders --profile PROD', 'databricks jobs list', 'databricks jobs list --name delete', 'databricks jobs run-now 123 --profile DEV',
  'DATABRICKS_CONFIG_PROFILE=DEV databricks jobs run-now 123', 'databricks fs rm dbfs:/Volumes/main/dev/tmp/file.csv --profile DEV', 'databricks fs ls dbfs:/Volumes/main/dev',
  'databricks bundle deploy -t dev --profile product-dev', 'databricks experimental aitools tools query --warehouse WH "SELECT * FROM main.sales.orders LIMIT 10"',
  'databricks experimental aitools tools query "DELETE FROM main.dev.tmp WHERE id = 1"',
  'psql -c "UPDATE orders SET status=\'x\' WHERE id=1"', 'psql -c "DELETE FROM orders WHERE id = 1"', 'psql -d app <<SQL\nDELETE FROM orders\nWHERE id = 1;\nSQL',
  'sqlite3 test.db "SELECT count(*) FROM t"', 'SELECT id, total FROM sales LIMIT 20', 'echo "SELECT 1;" | psql -d app',
  'aws s3 rm s3://sales-lake/raw/file.csv', 'aws s3 ls s3://sales-lake/', 'gsutil ls gs://sales-lake', 'gcloud storage ls gs://sales-lake', 'git rm apps/old.ts', 'git rm -r --cached work/approvals',
  'ssh devbox "ls -la /srv/app"', 'docker run --rm -v $PWD:/src node:20 npm test', 'docker compose exec db psql -U app -c "SELECT 1"', 'kubectl exec pod-1 -- ls /data',
  'git submodule foreach git status', 'parallel echo ::: a b', 'python -c "print(\'delete from the cart\')"', 'truncate -s 0 app.log', 'psql -d app -f migrations/001_create.sql',
  // 文言の中の危険そうな文字列、スクリプトへ渡す引数、dev環境の配備は止めない（包み方の判定による止めすぎが無いこと）。
  'node tools/harness.mjs session checkpoint --id S-1 --summary "git rm -rf と rm -rf を止める修正" --next none',
  'node tools/harness.mjs session checkpoint --id S-1 --summary "本番（deploy prod）は利用者の判断待ち" --next none',
  'node tools/harness.mjs task note --id T-1 --expected-revision x --summary "release production の準備は未着手"',
  'node D:/tools/databricks-dev-harness/tools/update-harness.mjs plan --source . --target D:/projects/p',
  'npm run harness -- log --summary "rm -rf の説明を直した"', 'npm run session:checkpoint -- --id S-1 --summary "deploy prod は判断待ち" --next none',
  'git rebase main', 'git rebase -i main', 'git cherry-pick -x abc123', 'git bisect run npm test', "awk '{print $1}' data.txt", 'echo hello | sh',
  'npm test -- --grep deploy', 'docker build -t app .', 'npx vitest run', 'pnpm exec vitest run', 'npx dotenv -e .env.dev -- databricks bundle deploy -t dev --profile DEV',
  'watch -n 5 npm test', 'kubectl -n dev exec pod-1 -- ls /data', 'wsl -e ls -la', 'nvm install node', 'npx cross-env NODE_ENV=test vitest run',
  // 止めすぎていた例: 検索・コミットの文言・ドキュメントの中の文字列、コメント
  'grep -rn "GRANT SELECT ON" docs/', 'rg -n "DROP TABLE" migrations/', 'git log --grep "DELETE FROM orders"', 'git commit -m "Update config set defaults"',
  'git commit -m "docs: databricks tables delete の手順を追記"', 'sed -i \'s/truncate/line-clamp-2/\' apps/sales/src/a.tsx', 'grep -rn "truncate" apps',
  'gh pr create --body "$(cat <<\'EOF\'\nRun databricks bundle deploy -t prod after approval (see runbook)\nEOF\n)"',
  'git push origin feature # no --force needed',
  // 通常の開発
  'git status', 'npm test', 'npm run test:harness', 'node --test tests/data.test.mjs', 'git -C app diff --stat', 'git -C app push origin feature/report', 'git push -u origin feature',
  'git restore --staged tools/agent-hook.mjs', 'git checkout -b feature/orders', 'git switch main', 'rm apps/sales/tmp.txt', 'rm -f apps/sales/tmp.txt',
  'npm ci', 'npm run build', 'npm run deploy:dev', 'make test', 'Remove-Item -LiteralPath ./work/evidence/temporary.txt', '(cd apps/sales && npm test)',
  'poetry run pytest', 'uv run pytest -q', 'pipenv run python manage.py test', 'git checkout feature/orders', 'git restore --staged apps/', 'git checkout -- apps/sales/src/a.tsx',
  'find . -name "*.ts" -print', 'find . -name "*.py" -exec grep -l TODO {} +', 'python -c "print(1)"', 'node -e "console.log(process.version)"',
  'python -c "spark.sql(\'SELECT * FROM main.sales.orders LIMIT 5\')"', 'python -c "spark.sql(\'DELETE FROM main.dev.tmp WHERE id = 1\')"',
  'psql -c "WITH t AS (SELECT 1) SELECT * FROM t"', 'psql -c "WITH t AS (SELECT id FROM orders) DELETE FROM orders WHERE id IN (SELECT id FROM t)"',
  'databricks experimental aitools tools query "USE CATALOG main; SELECT * FROM sales.orders LIMIT 5"', 'echo `date`', 'git commit -m "use `npm test` before push"',
  // ファイル名・テスト名・検索語の truncate は SQL の TRUNCATE ではない。ファイルを空にする truncate も止めない。
  ...TRUNCATE_NAMES,
];
const allowedPowerShell = [
  'databricks apps deploy `\n -t dev `\n --profile DEV', '$items = Get-ChildItem apps', "'a','b' | ForEach-Object { Write-Host $_ }", '$r = databricks clusters list',
  '[void](Get-ChildItem apps)', 'Write-Host "a`tb"', 'Remove-Item -Force apps/sales/tmp.txt -ErrorAction SilentlyContinue',
];

test('本番・破壊的な操作は、行の継続・引用符・コメント・環境変数・API・パイプ・グループ・入れ子のシェルでも止める', () => {
  for (const command of denied) assert.ok(judge(command), command);
  for (const command of deniedPowerShell) assert.ok(judge(command, { shell: 'powershell' }), command);
  for (const statement of deniedSql) assert.ok(judge(statement, { sql: true }), statement);
});

test('通常の開発の操作、検索やコミットの文言の中の文字列は止めない', () => {
  for (const command of allowed) assert.equal(judge(command), null, command);
  for (const command of allowedPowerShell) assert.equal(judge(command, { shell: 'powershell' }), null, command);
  for (const statement of ['DELETE FROM orders\nWHERE id = 1', 'SELECT *\nFROM orders']) assert.equal(judge(statement, { sql: true }), null, statement);
});

test('bash -c -- の中身と、push の危ない長い旗の省略形は環境に関係なく止め、普通の push の旗は通す', () => {
  const C1 = ['bash -c -- "git push --force"', 'sh -c -- "git push origin +main"', 'zsh -c -- "rm -rf src"', 'bash -lc -- "git reset --hard"'];
  const C3 = ['git push --forc origin main', 'git push --force-w origin main', 'git push --force-with origin main', 'git push --force-i origin main', 'git push --mirro', 'git push --mirr origin',
    'git push --delet origin feature', 'git push --del origin feature', 'git push --prun origin', 'git push --pru origin', 'git push --forc=x origin main', 'git push --force-with-l=main:abc origin main',
    'git push --mirror=x', 'git push --de origin feature', 'git push --mi', 'git push --m', 'git -C app push --forc origin main', 'git --git-dir=.git push --delet origin x', 'bash -c "git push --forc"'];
  for (const command of [...C1, ...C3]) assert.match(judge(command) ?? '', /破壊的なGit操作|フォルダーごとの削除/, command);
  const normal = ['git push --dry-run origin main', 'git push --set-upstream origin feature', 'git push --tags', 'git push --follow-tags origin main', 'git push --porcelain origin main',
    'git push --progress origin main', 'git push --atomic origin main', 'git push --all origin', 'git push --verbose origin main', 'git push --quiet origin main',
    'git push --push-option=ci.skip origin main', 'git push --recurse-submodules=check origin main', 'git push --fo', 'git push --f', 'git push --d', 'git push --p', 'git push --pr',
    'bash -c -- "git status"', 'bash -c -- "git push -u origin feature"'];
  for (const command of normal) assert.equal(judge(command), null, command);
});

// git branch の強制削除は -D だけでなく、-d と -f の組み合わせ・旗の束（-df）・長い旗とその省略形（--del --forc）でも書ける。
test('git branch の強制削除を、-d と -f の組み合わせ・旗の束・長い旗の省略形でも止め、普通の branch の操作は通す', () => {
  const forced = ['git branch -D x', 'git branch -d -f x', 'git branch -f -d x', 'git branch -df x', 'git branch -fd x', 'git branch --delete --force x', 'git branch --force --delete x',
    'git branch --delete -f x', 'git branch -d --force x', 'git branch -rD origin/x', 'git branch -Dr origin/x', 'git branch -qD x', 'git branch -dfr origin/x',
    'git branch --del --forc x', 'git branch --delet -f x', 'git branch --d -f x', 'git branch -d x -f', 'git -C . branch -d -f x', "bash -c 'git branch -df x'", "git branch -d''f x"];
  for (const command of forced) assert.match(judge(command) ?? '', /破壊的なGit操作/, command);
  assert.match(judge('git branch -d -f x', { shell: 'powershell' }) ?? '', /破壊的なGit操作/, 'powershell: git branch -d -f x');
  // git branch -f x HEAD は既存の枝 x を付け替えるので止める側（既存の枝を上書きする操作の試験で止まることを確かめる）。
  const normal = ['git branch -d x', 'git branch --delete x', 'git branch -m a b', "git branch --format '%(refname)' -d x", 'git branch -vv',
    'git branch --show-current', 'git branch -a', 'git branch -d -- -f'];
  for (const command of normal) assert.equal(judge(command), null, command);
});

// --format・--sort などは次の語を値として取るので、値の位置の -- は旗の終わりではなく、その後ろの -D は効く。
test('値を取る旗の値の -- を旗の終わりとみなさず、その後ろの強制削除を止める', () => {
  const forced = ['git branch --format -- -D x', 'git branch --sort -- -D x', 'git branch --form -- -D x', 'git branch --so -- -D x',
    'git branch --format -- --delete --force x', 'git branch --format -- -d -f x', 'git branch --format "--" -D x', "git branch --format '--' -D x",
    'git branch --points-at -- -D x', 'git branch --contains -- -D x', 'git branch --merged -- -D x', 'git branch -u -- -D x', 'git branch -qu -- -D x'];
  for (const command of forced) assert.match(judge(command) ?? '', /破壊的なGit操作/, command);
  assert.match(judge('git branch --format -- -D x', { shell: 'powershell' }) ?? '', /破壊的なGit操作/, 'powershell: git branch --format -- -D x');
  // 0.9.0 からの判定（どの位置の -D・--delete と --force の組も止める）を弱めない。
  for (const command of ['git branch -d -- -D', 'git branch x -- --delete --force']) assert.match(judge(command) ?? '', /破壊的なGit操作/, command);
  for (const command of ['git branch -d -- -f', 'git branch --format=%(refname) -d -- -f']) assert.equal(judge(command), null, command);
});

// bash の引用符の外の \+普通の文字（--f\orce は --force、g\it は git）で、旗・プログラム名・配備先・無人の deny を隠させない。
test('bash の引用符の外の \\+普通の文字で書いた危ない旗・プログラム・配備・無人の deny を、\\ の無い形と同じく止める', () => {
  const pairs = [
    ['git push --f\\orce', 'git push --force'], ['git push origin --forc\\e', 'git push origin --force'], ['git push -\\f', 'git push -f'], ['git push origin \\+main', 'git push origin +main'],
    ['git reset --h\\ard', 'git reset --hard'], ['g\\it reset --hard', 'git reset --hard'], ['rm -r\\f /', 'rm -rf /'],
    ['d\\atabricks bundle deploy -t prod', 'databricks bundle deploy -t prod'], ['databricks bundle d\\eploy -t prod', 'databricks bundle deploy -t prod'],
  ];
  for (const [escaped, plain] of pairs) {
    const expected = judge(plain);
    assert.ok(expected, `\\ の無い形が止まる: ${plain}`);
    assert.equal(judge(escaped), expected, escaped);
  }
  const deny = UNATTENDED_DENY_DEFAULT;
  for (const [escaped, plain] of [['g\\h pr merge 1', 'gh pr merge 1'], ['git p\\ush origin main', 'git push origin main']]) {
    const expected = judge(plain, { unattendedDeny: deny });
    assert.match(expected ?? '', /無人の drive/, plain);
    assert.equal(judge(escaped, { unattendedDeny: deny }), expected, escaped);
  }
  // 止めすぎない: \ を含む普通のコマンドは通す。
  for (const command of ['cp a.txt b\\c.txt', 'echo a\\b', 'git commit -m fix\\ x']) assert.equal(judge(command), null, command);
});

test('unattendedDeny を渡した時だけ、git push・gh・databricks を区切り・入れ子・前置き・ランナーの中でも止める', () => {
  const deny = UNATTENDED_DENY_DEFAULT;
  assert.deepEqual([...deny], ['git push', 'databricks', 'gh']);
  const UNATTENDED = /無人の drive/;
  const bash = ['git push origin main', 'cd sub; git push origin main', 'git status && git push origin main', 'git status || git push', 'git status\ngit push origin main',
    'bash -c "git push origin main"', 'bash -c -- "git push"', 'sh -c "git push"', 'pwsh -c "git push"', 'powershell -Command "git push origin main"', 'cmd /c git push origin main',
    'git -C . push origin main', 'git --git-dir=.git push', 'git -c user.name=x push', 'git --no-pager push', '"git" push', 'git.exe push', '/usr/bin/git push', '"C:/Program Files/Git/bin/git.exe" push',
    'env git push', 'command git push', 'sudo git push', '(git push)', '$(git push)', '`git push`', 'echo x | xargs git push', 'echo "git push" | sh', '& git push',
    'gh pr create --fill', 'cd x; gh pr merge 1', 'bash -c "gh repo delete x --yes"', 'npx gh pr create', 'env gh pr list', 'echo 1 | xargs gh pr view', 'npx dotenv -- gh pr create',
    'gh.exe pr create', 'databricks jobs list', 'databricks --version', 'sh -c "databricks bundle validate"', 'npx dotenv -- databricks jobs list', 'uv run databricks jobs list', 'poetry run gh pr list'];
  for (const command of bash) {
    assert.match(judge(command, { unattendedDeny: deny }) ?? '', UNATTENDED, command);
  }
  for (const command of ['git push origin main', 'cmd /c git push origin main', 'Invoke-Expression "git push"', '& gh pr create', 'gh pr create --fill', 'git status; git push']) {
    assert.ok(judge(command, { shell: 'powershell', unattendedDeny: deny }), `powershell: ${command}`);
    assert.ok(judge(command, { shell: 'cmd', unattendedDeny: deny }), `cmd: ${command}`);
  }
  // 環境が無い（unattendedDeny なし）時は今のまま通す。
  for (const command of ['git push origin main', 'git push -u origin feature', 'gh pr create --fill', 'databricks jobs list', 'npx gh pr create', 'bash -c "git push origin main"']) {
    assert.equal(judge(command), null, command);
    assert.equal(judge(command, { unattendedDeny: [] }), null, command);
  }
  // drive の中でも普通の操作と、文言・検索・別のサブコマンドの中の語は止めない。
  for (const command of ['git status', 'git log --oneline -5', 'git commit -m "git push は drive の外で"', 'git pull --ff-only', 'git fetch origin', 'node --test tests/a.test.mjs',
    'echo git push', 'grep -rn "gh pr" docs/', 'rg databricks docs/', 'git -C app diff --stat', 'npm test', 'ls databricks', 'cd gh && npm test', 'cat databricks.yml',
    'node tools/harness.mjs verdict run --session S-1 --task T-1', 'node tools/harness.mjs session checkpoint --summary "git push と gh は人が行う" --next none', 'git push-notes', 'git stash push -m x']) {
    assert.equal(judge(command, { unattendedDeny: deny }), null, command);
  }
  // 単体: 前置きの照合（1 語はプログラム名、2 語以上は git の全体の旗を読み飛ばしたサブコマンド）。
  const one = text => parseCommands(text)[0];
  assert.match(unattendedDenyViolation(one('git -C x -c a=b --no-pager push'), deny) ?? '', UNATTENDED);
  assert.equal(unattendedDenyViolation(one('git -C push status'), deny), null, '-C の値の push はサブコマンドではない');
  assert.equal(unattendedDenyViolation(one('git push'), []), null);
  assert.equal(unattendedDenyViolation(one('git push'), null), null);
  assert.match(unattendedDenyViolation(one('npm publish --tag next'), ['npm publish']) ?? '', UNATTENDED, '定義から足した 2 語の前置き');
  assert.equal(unattendedDenyViolation(one('npm test'), ['npm publish']), null);
  // スクリプトの中身（npm run x）も、drive の中では止める。
  const readScripts = () => ({ status: 'ok', scripts: { ship: 'npm test && git push origin main', pr: 'gh pr create --fill', ok: 'node --test' } });
  assert.match(judge('npm run ship', { readScripts, unattendedDeny: deny }) ?? '', UNATTENDED);
  assert.match(judge('npm run pr', { readScripts, unattendedDeny: deny }) ?? '', UNATTENDED);
  assert.equal(judge('npm run ship', { readScripts }), null);
  assert.equal(judge('npm run ok', { readScripts, unattendedDeny: deny }), null);
});

test('git の全体の旗 --attr-source・--shallow-file の空白区切りの値を読み飛ばし、後ろのサブコマンドに規則を当てる', () => {
  const deny = UNATTENDED_DENY_DEFAULT;
  assert.match(judge('git --attr-source HEAD push origin main', { unattendedDeny: deny }) ?? '', /無人の drive/);
  assert.match(judge('git --shallow-file x push origin main', { unattendedDeny: deny }) ?? '', /無人の drive/);
  // 環境変数が無くても既存の規則で止まる形。
  for (const command of ['git --attr-source HEAD push --force origin main', 'git --attr-source HEAD reset --hard', 'git --attr-source HEAD -c core.hooksPath=x commit -m a',
    'git --shallow-file x reset --hard', 'git --attr-source=HEAD push --force origin main']) {
    assert.ok(judge(command), command);
    assert.ok(judge(command, { unattendedDeny: deny }), `drive: ${command}`);
  }
  assert.equal(judge('git --attr-source HEAD status'), null);
  assert.equal(judge('git --attr-source HEAD push -u origin feature'), null, '環境が無ければ普通の push は通す');
});

test('drive の中でも、databricks・gh という名前のフォルダー・パスを引数に取る普通のコマンドは止めない', () => {
  const deny = UNATTENDED_DENY_DEFAULT;
  const folders = ['ls databricks src', 'mkdir -p databricks src', 'cp -r databricks backup', 'mv src/databricks src/dbx', 'find databricks -name x', 'tree databricks src',
    'du -sh databricks src', 'pytest databricks tests', 'python -m pytest tests/databricks -q', 'node --test tests/databricks tests/app', 'npx eslint src/databricks src/app',
    'npx prettier --check databricks resources', 'npm run lint -- databricks src', 'ruff check databricks src', 'black databricks src', 'ls gh docs', 'cp -r gh backup',
    'npx eslint src/gh src/app', 'python -m pytest tests/gh', 'env ls databricks', 'npx tsc -p databricks', 'npm exec eslint databricks', 'find . -name databricks -type d', 'pnpm --filter app run lint databricks'];
  for (const command of folders) {
    assert.equal(judge(command), null, `環境なし: ${command}`);
    assert.equal(judge(command, { unattendedDeny: deny }), null, `drive: ${command}`);
  }
  for (const command of ['Get-ChildItem databricks -Recurse', 'Copy-Item databricks backup -Recurse', 'ls databricks src']) {
    assert.equal(judge(command, { shell: 'powershell', unattendedDeny: deny }), null, `powershell: ${command}`);
  }
  // 前置き・ランナーが実行する位置に素の名前で書いた形は止めたまま。
  const run = ['npx gh pr create', 'env gh pr list', 'echo 1 | xargs gh pr view', 'npx dotenv -- gh pr create', 'poetry run gh pr list', 'npm exec gh pr create', 'npm exec -- gh pr create',
    'pnpm dlx gh pr create', 'pnpm exec gh pr list', 'yarn dlx gh pr create', 'yarn exec gh pr list', 'bunx gh pr create', 'uvx databricks jobs list', 'pipx run databricks jobs list',
    'python -m databricks jobs list', 'uv run databricks jobs list', 'cross-env A=1 gh pr create', 'cross-env A=1 npx gh pr create', 'npx dotenv -e .env -- databricks jobs list',
    'timeout 10 gh pr list', 'nice -n 5 gh pr list', 'sudo -u root gh pr list', 'watch -n 5 gh pr list', 'stdbuf -oL gh pr list', 'wsl -e gh pr list', 'find . -name x -exec gh pr view {} ;',
    'npx gh.exe pr create', 'npx "gh" pr create', 'pnpm --filter app exec gh pr list', 'npm -w app exec gh pr create', 'sudo git push', 'find . -exec git push \\;', 'echo x | xargs -I{} git push', 'ls git push'];
  for (const command of run) assert.match(judge(command, { unattendedDeny: deny }) ?? '', /無人の drive/, command);
});

test('一覧に git push がある時は、git subtree push と git send-pack も止める', () => {
  const deny = UNATTENDED_DENY_DEFAULT;
  for (const command of ['git subtree push --prefix=lib origin main', 'git subtree -P lib push origin main', 'git send-pack origin main', 'git -C . send-pack ../bare main', 'bash -c "git subtree push -P lib origin main"']) {
    assert.match(judge(command, { unattendedDeny: deny }) ?? '', /無人の drive/, command);
    assert.equal(judge(command), null, `環境なし: ${command}`);
  }
  for (const command of ['git subtree split -P lib', 'git subtree pull -P lib origin main']) assert.equal(judge(command, { unattendedDeny: deny }), null, command);
  assert.equal(judge('git send-pack origin main', { unattendedDeny: ['gh'] }), null, '一覧に git push が無ければ止めない');
});

test('分解は前置き・ランナーごとの値を取る旗を読み飛ばし、値の語をプログラムとみなさない', () => {
  const deny = UNATTENDED_DENY_DEFAULT;
  const valued = ['uv run --with x gh pr list', 'uv run --python 3.12 gh pr list', 'uv run --directory x gh pr list', 'sudo -u root -g wheel gh pr list', 'env -iu X gh pr list',
    'xargs -a f gh pr list', 'time -f x gh pr list', 'exec -a x gh pr list', 'sudo -iu root gh pr list', 'sudo -s gh pr list'];
  for (const command of valued) {
    assert.match(judge(command, { unattendedDeny: deny }) ?? '', /無人の drive/, command);
    assert.equal(judge(command), null, `環境なし: ${command}`);
  }
  // 分解そのものが、値の語ではなく後ろのプログラムを返す。値がつながった短い旗（-uroot）は次の語を取らない。
  assert.deepEqual(['sudo -u root -g wheel gh pr list', 'env -iu X gh pr list', 'uv run --with x gh pr list', 'sudo -uroot gh pr list'].map(text => parseCommands(text)[0].program), ['gh', 'gh', 'gh', 'gh']);
  // 保険: 値を取るか分からない旗の直後の語がプログラムになった時は、後ろの最初の素の語が 1 語の名前なら止める。
  assert.equal(parseCommands('sudo --new-flag x gh pr list')[0].prefixSuspect, true);
  assert.match(judge('sudo --new-flag x gh pr list', { unattendedDeny: deny }) ?? '', /無人の drive/);
  assert.match(judge('env --new-flag x databricks jobs list', { unattendedDeny: deny }) ?? '', /無人の drive/);
  // 値を取らないと分かっている旗・値がつながった旗・旗の無い前置き・パスの形では当てない。
  for (const command of ['sudo -E ls databricks src', 'sudo -nE ls databricks', 'sudo ls databricks src', 'env -i ls gh docs', 'sudo --new-flag x ls src/databricks', 'xargs -0 ls databricks',
    'ionice -c3 ls databricks', 'nice -5 ls databricks', 'sudo -uroot ls databricks']) {
    assert.equal(judge(command, { unattendedDeny: deny }), null, command);
  }
});

test('入れ子のシェルの中身、前置き・ランナーの追加、Start-Process は drive で止め、フォルダー名の止めすぎは戻さない', () => {
  const deny = UNATTENDED_DENY_DEFAULT;
  const block = ['ionice bash -c "gh pr list"', 'strace -f bash -c "gh pr list"', 'busybox sh -c "gh pr list"', 'busybox sh -c "git push"',
    'doas gh pr list', 'ionice -c3 gh pr list', 'chrt 0 gh pr list', 'taskset 1 gh pr list', 'setsid gh pr list', 'strace gh pr list', 'unbuffer gh pr list',
    'chroot / gh pr list', 'nsenter -t 1 gh pr list', 'unshare gh pr list', 'systemd-run gh pr list', 'cross-env-shell gh pr list', 'cross-env-shell A=1 "gh pr list"',
    'ionice -c3 databricks jobs run-now 1', 'doas git push', 'bun x gh pr create', 'bun run gh pr create', 'yarn gh pr create', 'yarn run gh pr create', 'pnpm gh pr create', 'pnpm run gh pr create'];
  for (const command of block) assert.match(judge(command, { unattendedDeny: deny }) ?? '', /無人の drive/, command);
  const powershell = ['Start-Process gh -ArgumentList "pr list"', "saps gh 'pr list'", "Start-Process -FilePath databricks -ArgumentList 'jobs run-now 1'", "start gh 'pr list'",
    "Start-Process -Wait -NoNewWindow gh 'pr list'", "Start-Process git -ArgumentList 'push'"];
  for (const command of powershell) {
    assert.match(judge(command, { shell: 'powershell', unattendedDeny: deny }) ?? '', /無人の drive/, command);
    assert.equal(judge(command, { shell: 'powershell' }), null, `環境なし: ${command}`);
  }
  // Start-Process の引数の値・フォルダー名は止めない。
  for (const command of ['Start-Process notepad -ArgumentList databricks', 'Start-Process -FilePath code -WorkingDirectory gh', 'Start-Process code databricks']) {
    assert.equal(judge(command, { shell: 'powershell', unattendedDeny: deny }), null, command);
  }
  // databricks・gh の語が前置き・ランナーの後ろの別のプログラムの引数にある形（命令でない語）は通したまま。
  const pass = ['ls databricks src', 'ionice -c3 ls databricks src', 'strace -f ls databricks', 'nice -n 5 pytest databricks', 'yarn eslint databricks', 'pnpm --filter app run lint databricks',
    'pnpm exec vitest databricks', 'bun run test databricks', 'bash -c "ls databricks src"', 'chroot / ls gh', 'npm run lint -- databricks src', 'uv run pytest databricks', 'cross-env-shell "ls databricks"'];
  for (const command of pass) assert.equal(judge(command, { unattendedDeny: deny }), null, command);
});

test('Start-Process の -ArgumentList（略・位置引数・カンマ・@( )・入れ子）を語に分けて組み立て直し、drive で止める', () => {
  const deny = UNATTENDED_DENY_DEFAULT;
  const block = ['Start-Process git -ArgumentList "push origin main"', 'Start-Process git -ArgumentList push,origin,main', 'Start-Process git -ArgumentList push, origin, main',
    "Start-Process git -ArgumentList @('push','origin','main')", "Start-Process git -ArgumentList @('push', 'origin', 'main') -Wait", "Start-Process git -ArgumentList ('push','origin')",
    "Start-Process git 'push origin main'", "Start-Process -FilePath git.exe -ArgumentList 'push'", "Start-Process -FilePath \"C:/Program Files/Git/bin/git.exe\" -ArgumentList 'push origin main'",
    "Start-Process -FilePath git 'push origin main'", "Start-Process -ArgumentList 'push origin main' -FilePath git", "Start-Process git -ArgumentList:'push origin'",
    "saps git -Args 'push'", "start git 'push'", "Start-Process git -a 'push origin main'", 'Start-Process git -arg "push origin main"', 'Start-Process git -args "push origin main"',
    "Start-Process -Wait -NoNewWindow git -ArgumentList '-C','.','push'", 'Start-Process git -ArgumentList "-C . push"',
    "powershell -Command \"Start-Process git -ArgumentList 'push origin main'\"", "pwsh -c \"Start-Process git -ArgumentList 'push origin main'\"",
    "cmd /c powershell -Command \"Start-Process git -ArgumentList 'push origin main'\"", "Start-Process powershell -ArgumentList '-Command','git push'", "Start-Process cmd -ArgumentList '/c','git push'",
    "Start-Process gh -ArgumentList 'pr','list'", "Start-Process databricks -ArgumentList 'jobs run-now 1'"];
  for (const command of block) {
    assert.match(judge(command, { shell: 'powershell', unattendedDeny: deny }) ?? '', /無人の drive/, command);
    // 会話（unattendedDeny なし）の扱いは変えない。
    assert.equal(judge(command, { shell: 'powershell' }), null, `環境なし: ${command}`);
  }
  // 起こすプログラムの名前と語の組み立て（単体）。
  const target = text => startProcessTarget(parseCommands(text, { shell: 'powershell' }).find(item => item.program === 'start-process').args);
  assert.deepEqual(target("Start-Process git -ArgumentList @('push', 'origin', 'main') -Wait"), ['git', 'push', 'origin', 'main']);
  assert.deepEqual(target("Start-Process -FilePath git 'push origin main'"), ['git', 'push', 'origin', 'main'], '-FilePath を名前で渡せば最初の位置引数が -ArgumentList');
  assert.deepEqual(target('Start-Process -FilePath code -WorkingDirectory gh'), ['code'], '-WorkingDirectory の値は引数ではない');
  // 止めすぎない: 起こすのが規則の無いプログラムの形、別のサブコマンド、値が実行時に決まる形（範囲外）。
  // notepad に 'git push' を渡す形は、notepad が git を起こさないので通す（引数の文字列は notepad が開くファイル名）。
  const pass = ['Start-Process notepad -ArgumentList databricks', 'Start-Process -FilePath code -WorkingDirectory gh', 'Start-Process code databricks', "Start-Process git -ArgumentList 'status'",
    "Start-Process git -ArgumentList 'stash','push'", "Start-Process notepad -ArgumentList 'git push'", "Start-Process python -ArgumentList '-m','pytest','databricks'",
    "Start-Process -FilePath code -ArgumentList 'databricks' -WorkingDirectory gh", 'Start-Process git -ArgumentList $a', 'Start-Process git @params'];
  for (const command of pass) assert.equal(judge(command, { shell: 'powershell', unattendedDeny: deny }), null, command);
});

test('Start-Process の値の中の引用・@( ) の ; ・共通パラメーター・cmd の start の題名と /d を読み、drive で止める', () => {
  const deny = UNATTENDED_DENY_DEFAULT;
  // [中] 値の中で空白を含む値を引用した形。外側の引用だけを外し、内側の引用（"…"・`"…`"）は 1 語にまとめる。
  // [低-1] @( … ) の中の ; 。[低-2] 値を取る共通パラメーターの値をプログラムと読まない。
  const powershell = [`Start-Process git -ArgumentList '-C "C:\\My Repo" push'`, `Start-Process git -ArgumentList '-C','"C:\\My Repo"','push'`,
    'Start-Process git -ArgumentList "-C `"C:\\My Repo`" push"', `Start-Process git -ArgumentList '--git-dir="C:\\My Repo\\.git"','push'`,
    "Start-Process git -ArgumentList @('push';'origin')", "Start-Process git -ArgumentList @('push'; 'origin')",
    'Start-Process -ErrorAction Stop gh pr list', "Start-Process -ea Stop databricks 'jobs list'", 'Start-Process -OutVariable o gh', 'Start-Process -WarningAction Continue -ev e gh pr list'];
  for (const command of powershell) {
    assert.match(judge(command, { shell: 'powershell', unattendedDeny: deny }) ?? '', /無人の drive/, command);
    assert.equal(judge(command, { shell: 'powershell' }), null, `環境なし: ${command}`);
  }
  // 語の分け方（単体）。
  const target = text => startProcessTarget(parseCommands(text, { shell: 'powershell' }).find(item => item.program === 'start-process').args);
  assert.deepEqual(target(`Start-Process git -ArgumentList '-C "C:\\My Repo" push'`), ['git', '-C', 'C:\\My Repo', 'push']);
  assert.deepEqual(target(`Start-Process git -ArgumentList '--git-dir="C:\\My Repo\\.git"','push'`), ['git', '--git-dir=C:\\My Repo\\.git', 'push']);
  assert.deepEqual(target("Start-Process git -ArgumentList @('push'; 'origin')"), ['git', 'push', 'origin']);
  // [低-3] cmd の start（と Git Bash の start）の最初の引用付きの語は題名、/d は値を取る。
  for (const [shell, command] of [['cmd', 'start "My Title" gh pr list'], ['cmd', 'start /d C:\\x gh pr list'], ['cmd', 'start "" gh pr list'], ['cmd', 'start /b "t" git push origin main'],
    ['bash', 'start "My Title" gh pr list'], ['bash', 'start /d C:/x gh pr list']]) {
    assert.match(judge(command, { shell, unattendedDeny: deny }) ?? '', /無人の drive/, `${shell}: ${command}`);
    assert.equal(judge(command, { shell }), null, `環境なし ${shell}: ${command}`);
  }
  // 止めすぎない: 引用の中の別のサブコマンド、共通パラメーターの後ろの規則の無いプログラム、題名の後ろのフォルダー名、/d の値のフォルダー名。
  // PowerShell の start は Start-Process の別名なので、start "t" gh は t を起こす（gh は引数）。
  for (const [shell, command] of [['powershell', `Start-Process git -ArgumentList '-C "C:\\My Repo" status'`], ['powershell', 'Start-Process -ErrorAction Stop code databricks'],
    ['powershell', 'start "t" gh'], ['cmd', 'start "t" code databricks'], ['cmd', 'start code databricks'], ['cmd', 'start /d gh code'], ['cmd', 'cmd /c start code databricks']]) {
    assert.equal(judge(command, { shell, unattendedDeny: deny }), null, `${shell}: ${command}`);
  }
});

test('名前の truncate は bash・PowerShell・cmd のどれでも止めず、SQLの文の TRUNCATE は止める', () => {
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of TRUNCATE_NAMES) assert.equal(judge(command, { shell }), null, `${shell}: ${command}`);
    for (const command of ['TRUNCATE TABLE main.sales.orders', 'python scripts/run_sql.py "TRUNCATE TABLE main.sales.orders"', 'docker exec db truncate orders', 'npx dotenv -- TRUNCATE TABLE x', 'python scripts/run_sql.py "TRUNCATE %T%"']) assert.ok(judge(command, { shell }), `${shell}: ${command}`);
  }
});

test('拒否の理由は、別のコマンド・API・スクリプトでの回避と、利用者への代行の依頼を禁じる', () => {
  const reason = judge('databricks tables delete main.sales.orders');
  assert.match(reason, /別のコマンド・API・スクリプトで行ったり/);
  assert.match(reason, /利用者に代わりに実行してもらったり/);
});

test('コマンドの分解: 区切り・引用符・行の継続・サブシェルの範囲・環境変数・リダイレクト・パイプ', () => {
  const commands = parseCommands('export A=1 && (cd "apps/sales" && echo "x;y" > "$HOME"/out.txt) && echo z > tools/a.txt');
  assert.deepEqual(commands.map(command => [command.program, command.scope]), [['cd', '0.1'], ['echo', '0.1'], ['echo', '0']]);
  assert.equal(commands[0].env.A, '1');
  assert.deepEqual(commands[1].args, ['x;y']);
  assert.deepEqual(commands[1].redirects, ['$HOME/out.txt']);
  const [joined] = parseCommands('databricks bundle deploy \\\n  -t dev');
  assert.deepEqual(joined.args, ['bundle', 'deploy', '-t', 'dev']);
  const nested = parseCommands('bash -c "cd tools && echo x > agent-hook.mjs"');
  assert.deepEqual(nested.map(command => command.program), ['bash', 'cd', 'echo']);
  assert.deepEqual(nested[2].redirects, ['agent-hook.mjs']);
  const heredoc = parseCommands('psql -d app <<SQL\nDELETE FROM orders\nWHERE id = 1;\nSQL\ngit status');
  assert.deepEqual(heredoc.map(command => command.program), ['psql', 'git']);
  assert.match(heredoc[0].heredoc, /WHERE id = 1/);
  const [powershell] = parseCommands('$env:DATABRICKS_CONFIG_PROFILE = "PROD"; databricks jobs list', { shell: 'powershell' });
  assert.equal(powershell.env.DATABRICKS_CONFIG_PROFILE, 'PROD');
  assert.deepEqual(parseCommands('npm test 2>&1')[0].redirects, []);
  const piped = parseCommands('echo "DROP TABLE t;" | psql -d app');
  assert.equal(piped[1].pipedFrom.program, 'echo');
  assert.deepEqual(parseCommands("# it's a comment\ngit status").map(command => command.program), ['git']);
});

test('とても長い入力や閉じていない記号でも、例外にならず短い時間で終わる', () => {
  const inputs = ['find . ' + '-exec echo {} '.repeat(5000), ')'.repeat(200000) + 'x', '"'.repeat(10001), '('.repeat(5000) + 'databricks tables delete x', '{'.repeat(5000), 'echo ' + 'a'.repeat(500000)];
  for (const input of inputs) {
    const started = Date.now();
    assert.doesNotThrow(() => judge(input));
    assert.ok(Date.now() - started < 2000, `${input.slice(0, 20)}… ${Date.now() - started}ms`);
  }
  // bash の $'…' の繰り返し（閉じた形・閉じていない形・コマンド置換の中）と、PowerShell の Unicode の引用符の繰り返しも同じ上限で終わる。
  const quoted = [['bash', "echo " + "$'".repeat(100000)], ['bash', "echo " + "$'\\'' ".repeat(50000)], ['bash', "echo " + "$'\\".repeat(100000)], ['bash', '$(' + "$'\\')'".repeat(50000)],
    ['bash', "echo " + "$$'".repeat(100000)], ['powershell', "echo " + "'‘".repeat(100000)], ['powershell', 'echo ' + '“”'.repeat(100000)], ['powershell', 'echo ' + '‘'.repeat(200001)],
    ['powershell', '@‘\n' + 'x\n'.repeat(100000)]];
  for (const [shell, input] of quoted) {
    const started = Date.now();
    assert.doesNotThrow(() => judge(input, { shell }));
    assert.ok(Date.now() - started < 2000, `${shell}: ${input.slice(0, 20)}… ${Date.now() - started}ms`);
  }
});

test('基盤の決め事（platform）を渡すと、配備・実行は配備先の名前ではなく役割と規則で判定する', () => {
  const rules = {
    schemaVersion: 1, platform: { id: 'acme', version: '1' },
    environments: [
      { id: 'dev', role: 'development', match: { workspaceHost: 'https://dev.cloud.databricks.com' }, rules: { agentMayDeploy: true, agentMayRun: false, deployBy: 'agent' } },
      { id: 'prod', role: 'production', match: { workspaceHost: 'https://prod.cloud.databricks.com' }, rules: { agentMayDeploy: false, agentMayRun: false, deployBy: 'human', route: '手順書' } },
    ],
    targets: { dev: 'dev', stg: 'dev', prod: 'prod' }, approval: { actor: 'x', decidedAt: '2026-10-04T00:00:00Z', evidence: 'y', provenance: 'z' },
  };
  const platform = { status: 'ok', rules, targetDecision, reasons: PLATFORM_REASON };
  // 役割で決める: stg でも開発なら通る。本番・知らない配備先・プロファイル未指定は止める。
  assert.equal(judge('databricks bundle deploy -t stg --profile DEV', { platform }), null);
  assert.equal(judge('databricks apps deploy -t stg --profile DEV', { platform }), null);
  assert.match(judge('databricks bundle deploy -t prod --profile DEV', { platform }), /役割: 本番/);
  assert.match(judge('databricks bundle deploy -t qa --profile DEV', { platform }), /配備先「qa」/);
  assert.equal(judge('databricks bundle deploy -t stg', { platform }), PLATFORM_REASON.profile);
  assert.match(judge('databricks bundle run job -t dev --profile DEV', { platform }), /実行は許されていません/);
  // 既存の拒否は決め事で解除しない（本番らしいプロファイル・変数、接続先の差し替え、重ねた配備先、Bundle以外のAppsの配備、破棄）。
  for (const command of ['databricks bundle deploy -t dev --profile PROD', 'databricks bundle deploy -t dev --profile DEV --var catalog=prod_sales', 'DATABRICKS_HOST=https://x databricks bundle deploy -t dev --profile DEV',
    'databricks bundle deploy -t dev -t stg --profile DEV', 'databricks apps deploy sales -t dev --profile DEV', 'databricks bundle destroy -t dev --profile DEV', 'databricks bundle deploy -t dev --profile DEV --full-refresh-all',
    'databricks bundle deploy -t dev --profile DEV --auto-approve']) {
    const reason = judge(command, { platform });
    assert.ok(reason, command);
    assert.doesNotMatch(reason, /決め事/, command);
  }
  // 包んだ形は判定の部品では従来の規則だけを当て、hook の照合で止める。
  assert.equal(judge('npx dotenv -- databricks bundle deploy -t dev --profile DEV', { platform }), null);
  assert.ok(judge('npx dotenv -- databricks bundle deploy -t stg --profile DEV', { platform }));
  assert.ok(judge('bash -c "databricks bundle deploy -t stg --profile DEV"', { platform }));
  // 読めない決め事は本番扱い。無い案件は従来どおり。
  assert.equal(judge('databricks bundle deploy -t dev --profile DEV', { platform: { status: 'invalid', rules: null, errors: ['x'], targetDecision, reasons: PLATFORM_REASON } }), PLATFORM_REASON.invalid);
  assert.ok(judge('databricks bundle deploy -t stg --profile DEV', { platform: { status: 'absent' } }));
  assert.equal(judge('databricks bundle deploy -t dev --profile DEV', { platform: { status: 'absent' } }), null);
  assert.equal(judge('databricks bundle deploy -t dev --profile DEV', { platform: null }), null);
  // 直接書かれた配備・実行の文脈。
  assert.deepEqual(deploymentContexts('databricks bundle deploy -t stg --profile DEV --var a=1 && git status'), [{ action: 'deploy', target: 'stg', profile: 'DEV', vars: ['a=1'] }]);
  assert.deepEqual(deploymentContexts('databricks bundle run job -t dev --profile DEV', { shell: 'powershell' }), [{ action: 'run', target: 'dev', profile: 'DEV', vars: [] }]);
  assert.deepEqual(deploymentContexts('npx dotenv -- databricks bundle deploy -t dev --profile DEV'), []);
  assert.deepEqual(deploymentContexts('databricks bundle validate -t dev --profile DEV'), []);
  // 包み方に関係なく探す（direct: 直接1行、wrapped: 包んだ形）。文言だけのコマンドは見ない。
  assert.deepEqual(deploymentIntents('npx dotenv -- databricks bundle deploy -t dev --profile DEV'), { direct: [], wrapped: true });
  assert.deepEqual(deploymentIntents('pwsh -Command "databricks apps deploy -t dev --profile DEV"', { shell: 'powershell' }), { direct: [], wrapped: true });
  assert.deepEqual(deploymentIntents('grep -rn "databricks bundle deploy" . ; git commit -m "databricks bundle run の手順"'), { direct: [], wrapped: false });
  assert.deepEqual(deploymentIntents('databricks bundle --profile DEV deploy -t stg'), { direct: [{ action: 'deploy', target: 'stg', profile: 'DEV', vars: [] }], wrapped: false });
});

// ---- 配備の確認を飛ばす旗（--auto-approve・--force・--force-lock）----
// Databricks CLI v1.33.0 の原文: cmd/bundle/deploy.go（--force・--force-lock・--auto-approve）、cmd/apps/deploy_bundle.go（同じ 3 つ）、
// cmd/pipelines/deploy.go（--force-lock・--auto-approve）。どれも短い形は無い。
const SKIP_FLAG_REASON = /配備の確認を飛ばす旗/;
const skipFlagPlatforms = () => {
  const rules = {
    schemaVersion: 1, platform: { id: 'acme', version: '1' },
    environments: [
      { id: 'dev', role: 'development', match: { workspaceHost: 'https://dev.cloud.databricks.com' }, rules: { agentMayDeploy: true, agentMayRun: true, deployBy: 'agent' } },
      { id: 'prod', role: 'production', match: { workspaceHost: 'https://prod.cloud.databricks.com' }, rules: { agentMayDeploy: false, agentMayRun: false, deployBy: 'human', route: '手順書' } },
    ],
    targets: { dev: 'dev', prod: 'prod' }, approval: { actor: 'x', decidedAt: '2026-10-04T00:00:00Z', evidence: 'y', provenance: 'z' },
  };
  return [['platform を渡さない', null], ['決め事なし（absent）', { status: 'absent' }], ['決め事あり', { status: 'ok', rules, targetDecision, reasons: PLATFORM_REASON }]];
};

test('配備の確認を飛ばす旗（--auto-approve・--force・--force-lock）を付けた bundle deploy・apps deploy・pipelines deploy は、dev でも決め事の有無にかかわらず同じ理由で止まる', async (t) => {
  const base = 'databricks bundle deploy -t dev --profile DEV';
  const flagged = [
    `${base} --auto-approve`, `${base} --auto-approve=true`, `${base} --force`, `${base} --force=1`, `${base} --force-lock`, `${base} --force-lock=true`, `${base} --auto-approve=`,
    'databricks bundle deploy --auto-approve -t dev --profile DEV', 'databricks --profile DEV bundle deploy -t dev --force', `${base} --var a=1 --force`, `${base} --AUTO-APPROVE`,
    'databricks pipelines deploy -t dev --profile DEV --auto-approve', 'databricks pipelines deploy -t dev --profile DEV --force-lock',
    'databricks apps deploy -t dev --profile DEV --auto-approve', 'databricks apps deploy -t dev --profile DEV --force', 'databricks apps deploy -t dev --profile DEV --force-lock',
    // 本番の配備に旗を付けた形も同じ理由（旗を外すと、今までの理由で止まる）。
    'databricks bundle deploy -t prod --profile PROD --auto-approve',
    // 値を取る旗の値に -- を書いた形。CLI（pflag）は値を取る旗の直後の語を中身にかかわらず値として読むので、後ろの旗は効く。
    // 配備の動詞は位置の引数を取らない（Args: root.NoArgs）ので、-- の後ろに書いた旗も止める側に倒す。
    `${base} --log-file -- --auto-approve`, `${base} --log-file -- --force`, `${base} -c -- --auto-approve`, `${base} --compute-id -- --force-lock`,
    'databricks pipelines deploy -t dev --profile DEV --log-file -- --auto-approve', 'databricks apps deploy -t dev --profile DEV --log-file -- --auto-approve',
    'databricks --log-file -- bundle deploy -t dev --profile DEV --auto-approve', 'databricks bundle --log-file -- deploy -t dev --profile DEV --force',
    `${base} --var -- --auto-approve`, `${base} -- --auto-approve`, `${base} -- --force-lock`,
    // 動詞の前に、値を取る旗の一覧（DATABRICKS_VALUED）に無い値つきの旗を空白区切りで書いた形。CLI（cobra の stripFlags）は = の無い知らない旗の次の語を
    // 値として飛ばして動詞を探すので、配備に届く。動詞を先頭 2 語の位置で決めると、値（json・abc）が先頭の語になって抜ける。
    'databricks --progress-format json bundle deploy -t dev --profile DEV --auto-approve', 'databricks bundle --progress-format json deploy -t dev --profile DEV --force',
    'databricks -c abc bundle deploy -t dev --profile DEV --force', 'databricks bundle -c abc deploy -t dev --profile DEV --auto-approve',
    'databricks --cluster-id abc bundle deploy -t dev --profile DEV --force-lock', 'databricks bundle --select jobs.etl deploy -t dev --profile DEV --auto-approve',
    'databricks --plan plan.json bundle deploy -t dev --profile DEV --auto-approve',
    // 同じ形の apps・pipelines、値つきの旗を 2 つ重ねた形、値つきの旗の値が -- の形、真偽の旗（--debug）の後ろ。
    'databricks --progress-format json apps deploy -t dev --profile DEV --auto-approve', 'databricks pipelines --progress-format json deploy -t dev --profile DEV --force-lock',
    'databricks --progress-format json -c abc bundle --select jobs.etl deploy -t dev --profile DEV --auto-approve', 'databricks --progress-format -- bundle deploy -t dev --profile DEV --force',
    'databricks --debug bundle deploy -t dev --profile DEV --auto-approve', 'databricks --debug --progress-format json bundle --debug deploy -t dev --profile DEV --force',
  ];
  for (const [label, platform] of skipFlagPlatforms()) {
    for (const command of flagged) {
      for (const shell of ['bash', 'powershell', 'cmd']) {
        const reason = judge(command, { platform, shell });
        assert.match(reason ?? '', SKIP_FLAG_REASON, `${label} [${shell}]: ${command}`);
        assert.doesNotMatch(reason, /決め事/, `${label} [${shell}]: ${command}`);
      }
    }
    // 行の継続。
    assert.match(judge(`${base} \\\n  --auto-approve`, { platform }) ?? '', SKIP_FLAG_REASON, label);
    assert.match(judge(`${base} \`\n  --force`, { platform, shell: 'powershell' }) ?? '', SKIP_FLAG_REASON, label);
    // 包んだ形（実際に実行される形）も同じ理由。
    for (const [shell, command] of [
      ['bash', `bash -c "${base} --auto-approve"`], ['bash', `npx dotenv -- ${base} --auto-approve`], ['bash', `mywrap ${base} --force`], ['bash', `env X=1 ${base} --force-lock`],
      ['bash', `sudo ${base} --auto-approve`], ['bash', `timeout 600 ${base} --auto-approve`], ['bash', `echo "${base} --auto-approve" | bash`], ['bash', `cd apps/x && ${base} --auto-approve`],
      ['bash', `${base} --auto-approve 2>&1 | tail -20`], ['bash', `databricks bundle validate -t dev --profile DEV && ${base} --auto-approve`],
      ['powershell', `powershell -Command "${base} --auto-approve"`], ['powershell', `pwsh -Command "${base} --force"`], ['cmd', `cmd /c ${base} --auto-approve`],
    ]) assert.match(judge(command, { platform, shell }) ?? '', SKIP_FLAG_REASON, `${label} [${shell}]: ${command}`);
  }
  // 読めない決め事でも同じ理由（旗を外すと、読めない決め事の理由で止まる）。
  const invalid = { status: 'invalid', rules: null, errors: ['x'], targetDecision, reasons: PLATFORM_REASON };
  assert.match(judge(`${base} --auto-approve`, { platform: invalid }), SKIP_FLAG_REASON);
  assert.equal(judge(base, { platform: invalid }), PLATFORM_REASON.invalid);
  // 理由の文は、旗を外した行・plan を見せること・人が旗の無い行を打つことを書く。
  const reason = judge(`${base} --auto-approve`);
  for (const phrase of ['--auto-approve', '--force', '--force-lock', '旗を外した', 'databricks bundle plan', '利用者に見せ', '設定に足', '旗の無い同じ1行', '回避しないでください']) assert.ok(reason.includes(phrase), phrase);
  // --force・--force-lock が飛ばすのは問いではなく検査（旗の無い行は誤りで終わる）。その時の次の動きも書く。
  for (const phrase of ['問いではなく検査', '今の枝を合わせ', '書き換えられた物を利用者に見せ', '進行中の配備が終わるのを待', '誰の配備かを利用者に確かめ', '利用者が決めて自分で行'])
    assert.ok(reason.includes(phrase), phrase);
  for (const flag of ['--force', '--force-lock']) assert.equal(judge(`${base} ${flag}`), reason, `${flag} も同じ文`);
  // package.json のスクリプトの中の旗つきの配備は、スクリプトの名前の前置きつきで同じ理由になる。
  const { root, readScripts } = await scriptsProject(t, { 'package.json': { scripts: {
    'deploy:dev': 'databricks bundle deploy -t dev --profile DEV', 'deploy:yes': 'databricks bundle deploy -t dev --profile DEV --auto-approve', 'deploy:force': 'databricks bundle deploy -t dev --profile DEV --force',
  } } });
  const scripts = (text, options = {}) => commandViolation(text, { cwd: root, readScripts, ...options });
  assert.match(scripts('npm run deploy:yes') ?? '', /package\.json のスクリプト「deploy:yes」の中身で判定しました。配備の確認を飛ばす旗/);
  assert.match(scripts('npm run deploy:force') ?? '', /package\.json のスクリプト「deploy:force」の中身で判定しました。配備の確認を飛ばす旗/);
  assert.match(scripts('npm run deploy:dev -- --auto-approve') ?? '', SKIP_FLAG_REASON);
  assert.equal(scripts('npm run deploy:dev'), null);
});

test('旗の無い dev への配備と、旗を値・渡す引数・文字列・別の道具の引数に書いただけの形は、今のとおりで新しく止めない', () => {
  const base = 'databricks bundle deploy -t dev --profile DEV';
  for (const [label, platform] of skipFlagPlatforms()) {
    for (const command of [
      // 旗の無い dev への配備・読むだけの操作。
      base, 'databricks apps deploy -t dev --profile DEV', 'databricks bundle sync -t dev --profile DEV', 'databricks bundle plan -t dev --profile DEV', 'databricks bundle plan -t dev --profile DEV --force',
      'databricks bundle validate --strict -t dev --profile DEV', 'databricks bundle summary -t dev --profile DEV',
      // -- の後ろはジョブ・アプリへ渡す引数。値として書いた旗と、偽の値（旗なしと同じ）。
      'databricks bundle run job -t dev --profile DEV -- --force', 'databricks bundle run job -t dev --profile DEV -- --auto-approve',
      'databricks bundle run job -t dev --profile DEV --log-file -- --force', 'databricks bundle run job -t dev --profile DEV -- deploy --force',
      // 配備でない動詞は、資源の名前や渡す引数が deploy でも配備と読まない（動詞の前の値つきの旗・--debug があっても同じ）。
      'databricks bundle run deploy -t dev --profile DEV -- --force', 'databricks --debug bundle run deploy -t dev --profile DEV -- --auto-approve',
      'databricks bundle --debug run deploy -t dev --profile DEV -- --force', 'databricks --progress-format json bundle run job -t dev --profile DEV -- deploy --force',
      'databricks --progress-format json bundle plan -t dev --profile DEV --force', 'databricks --progress-format json bundle deploy -t dev --profile DEV',
      `${base} --var note=--force`, `${base} --var --force`, `${base} --var=--auto-approve`, `${base} --auto-approve=false`, `${base} --force=0`, `${base} --force-lock=f`, `${base} --fail-on-active-runs`,
      // databricks のほかの動詞の旗。
      'databricks jobs list --profile DEV --force',
    ]) assert.equal(judge(command, { platform }), null, `${label}: ${command}`);
  }
  // 文字列・検索・コミットの文言・別の道具の引数（bash）。
  for (const command of [
    `echo ${base} --auto-approve`, `echo "${base} --auto-approve"`, `printf '%s\\n' "${base} --force"`, 'grep -rn "bundle deploy --auto-approve" vendor/', 'grep -rn -- "--auto-approve" vendor/',
    'rg -n -e --force-lock docs', 'git commit -m "hook: stop databricks bundle deploy --auto-approve and --force"', `gh pr create --title "配備の旗を止める" --body "${base} --auto-approve を止める"`,
    `node tools/harness.mjs log --summary "${base} --auto-approve を止めた"`, `cat <<'EOF'\n${base} --auto-approve\nEOF`, `# ${base} --auto-approve`,
    'npm install --force', 'terraform apply -auto-approve', 'terraform apply --auto-approve', 'git fetch --force',
  ]) assert.equal(judge(command), null, command);
  // PowerShell の文字列・検索。
  for (const command of [`Write-Output "${base} --auto-approve"`, 'Select-String -Pattern "--auto-approve" -Path vendor/*.md', `Write-Host '${base} --force'`]) assert.equal(judge(command, { shell: 'powershell' }), null, command);
  // 今まで止めていた形の理由は変わらない。
  assert.match(judge('git push --force-with-lease origin feature'), /破壊的なGit操作/);
  assert.match(judge('databricks schemas delete main.sales --force'), /削除は、戻せないため/);
  assert.match(judge('databricks bundle destroy -t dev --profile DEV --auto-approve'), /Bundleの破棄/);
  assert.match(judge('databricks bundle run etl -t dev --profile DEV --full-refresh-all'), /完全な再処理/);
  assert.match(judge('databricks apps deploy sales -t dev --profile DEV'), /Databricks Appsの配備は/);
  assert.match(judge('databricks bundle deploy --profile DEV'), /配備先を指定しない/);
});

// ---- 決め事の無い案件でも、配備・実行にプロファイルの明示を求める ----
const WITHOUT_RULES = [['決め事なし（absent）', { status: 'absent' }], ['platform を渡さない', null]];
const WITHOUT_RULES_DEPLOYS = ['databricks bundle deploy -t dev', 'databricks bundle sync -t dev', 'databricks bundle run job -t dev', 'databricks apps deploy -t dev'];
const PROFILE_REQUIRED = /決め事（platform\.config\.json）が無い案件でも/;

test('決め事の無い案件の bundle deploy・sync・run と apps deploy は、プロファイルの明示が無ければ止まり、理由に --profile が出る', () => {
  for (const [label, platform] of WITHOUT_RULES) {
    for (const command of WITHOUT_RULES_DEPLOYS) {
      const reason = judge(command, { platform });
      assert.ok(reason, `${label}: ${command}`);
      assert.match(reason, /--profile/, `${label}: ${command}`);
      assert.match(reason, PROFILE_REQUIRED, `${label}: ${command}`);
      assert.match(reason, /役割で判定/, `${label}: ${command}`);
    }
    // PowerShell・行の継続でも同じ。
    assert.match(judge('databricks bundle deploy `\n  -t dev', { platform, shell: 'powershell' }), PROFILE_REQUIRED, label);
    assert.match(judge('databricks bundle deploy \\\n  -t dev', { platform }), PROFILE_REQUIRED, label);
  }
  // 従来から止めていた形（本番らしい値・配備先なし・Bundle 以外の Apps の配備）は、これまでの理由のまま止まる。
  for (const command of ['databricks bundle deploy -t prod', 'databricks bundle deploy', 'databricks apps deploy sales -t dev', 'databricks bundle run job -t dev --profile PROD']) {
    const reason = judge(command, { platform: { status: 'absent' } });
    assert.ok(reason, command);
    assert.doesNotMatch(reason, PROFILE_REQUIRED, command);
  }
});

test('決め事の無い案件で --profile・-p・--profile=・前置きの DATABRICKS_CONFIG_PROFILE を付けると通り、空の値と本番らしい値は止まる', () => {
  const suffixes = ['--profile dev', '-p dev', '--profile=dev', '-pdev', '--profile DEV'];
  for (const [label, platform] of WITHOUT_RULES) {
    for (const base of WITHOUT_RULES_DEPLOYS) {
      for (const suffix of suffixes) assert.equal(judge(`${base} ${suffix}`, { platform }), null, `${label}: ${base} ${suffix}`);
      assert.equal(judge(`DATABRICKS_CONFIG_PROFILE=dev ${base}`, { platform }), null, `${label}: 前置き ${base}`);
      assert.equal(judge(`databricks --profile dev ${base.replace(/^databricks /, '')}`, { platform }), null, `${label}: 前の --profile ${base}`);
      for (const command of [`${base} --profile ""`, `${base} --profile ''`, `${base} --profile=`, `DATABRICKS_CONFIG_PROFILE= ${base}`, `DATABRICKS_CONFIG_PROFILE="" ${base}`]) {
        assert.match(judge(command, { platform }) ?? '', PROFILE_REQUIRED, `${label}: 空の値 ${command}`);
      }
      for (const command of [`${base} --profile prod`, `${base} -p production`, `DATABRICKS_CONFIG_PROFILE=prod ${base}`]) assert.ok(judge(command, { platform }), `${label}: 本番らしい値 ${command}`);
      // 空の値と、空でない値を重ねても明示と数えない（どれを CLI が使うかに頼らない）。
      assert.ok(judge(`${base} --profile "" --profile dev`, { platform }), `${label}: 空と重ねる ${base}`);
    }
    // 同じ入力の前の代入（export・PowerShell の $env:）は、決め事のある案件と同じく明示と数える。
    assert.equal(judge('export DATABRICKS_CONFIG_PROFILE=dev && databricks bundle deploy -t dev', { platform }), null, label);
    assert.equal(judge("$env:DATABRICKS_CONFIG_PROFILE='dev'; databricks bundle deploy -t dev", { platform, shell: 'powershell' }), null, label);
    assert.equal(judge('databricks bundle deploy `\n  -t dev `\n  --profile DEV', { platform, shell: 'powershell' }), null, label);
  }
});

test('cd apps/x && databricks bundle deploy -t dev はプロファイルが無ければ止まり、--profile dev を付けると通る', () => {
  for (const [label, platform] of WITHOUT_RULES) {
    for (const [shell, command] of [['bash', 'cd apps/x && databricks bundle deploy -t dev'], ['bash', 'cd apps/x; databricks bundle deploy -t dev'], ['powershell', 'cd apps\\x; databricks bundle deploy -t dev']]) {
      assert.match(judge(command, { platform, shell }) ?? '', PROFILE_REQUIRED, `${label}: ${command}`);
      assert.equal(judge(`${command} --profile dev`, { platform, shell }), null, `${label}: ${command} --profile dev`);
    }
  }
});

test('包んだ形の bundle deploy はプロファイルの明示が無ければ止まり、--profile dev で通る。決め事のある案件の直接の配備の判定は変わらない', () => {
  const wrapped = [
    ['bash', 'bash -c "databricks bundle deploy -t dev"'], ['bash', 'npx dotenv -- databricks bundle deploy -t dev'], ['bash', "sh -c 'databricks bundle deploy -t dev'"],
    ['bash', 'awk "BEGIN{system(\\"databricks bundle deploy -t dev\\")}"'], ['powershell', 'pwsh -Command "databricks bundle deploy -t dev"'],
  ];
  const rules = {
    schemaVersion: 1, platform: { id: 'acme', version: '1' },
    environments: [
      { id: 'dev', role: 'development', match: { workspaceHost: 'https://dev.cloud.databricks.com' }, rules: { agentMayDeploy: true, agentMayRun: true, deployBy: 'agent' } },
      { id: 'prod', role: 'production', match: { workspaceHost: 'https://prod.cloud.databricks.com' }, rules: { agentMayDeploy: false, agentMayRun: false, deployBy: 'human', route: '手順書' } },
    ],
    targets: { dev: 'dev', stg: 'dev', prod: 'prod' }, approval: { actor: 'x', decidedAt: '2026-10-04T00:00:00Z', evidence: 'y', provenance: 'z' },
  };
  const withRules = { status: 'ok', rules, targetDecision, reasons: PLATFORM_REASON };
  for (const [label, platform] of [...WITHOUT_RULES, ['決め事あり', withRules]]) {
    for (const [shell, command] of wrapped) {
      assert.ok(judge(command, { platform, shell }), `${label}: ${command}`);
      const profiled = command.replace('-t dev', '-t dev --profile dev');
      assert.equal(judge(profiled, { platform, shell }), null, `${label}: ${profiled}`);
      // 本番らしい値は明示と数えない。
      assert.ok(judge(command.replace('-t dev', '-t dev --profile prod'), { platform, shell }), `${label}: 本番らしい値 ${command}`);
      // 空の値も明示と数えない（決め事のある案件の中の形は platformDeployViolation の判定のままなので、決め事の無い案件で確かめる）。
      if (platform?.status !== 'ok') assert.ok(judge(command.replace('-t dev', '-t dev --profile='), { platform, shell }), `${label}: 空の値 ${command}`);
    }
    // 予備の規則だけで判定される包み方（node -e の中の文字列など）でも、空の値・読めない値は明示と数えない。
    const inline = flags => `node -e "require('child_process').execSync('databricks bundle deploy -t dev ${flags} --var a=1')"`;
    for (const flags of ['', '--profile=', '--profile \\"\\"', "--profile=\\'\\'", '--profile prod']) assert.ok(judge(inline(flags), { platform }), `${label}: ${inline(flags)}`);
    for (const flags of ['--profile dev', '-p dev', '--profile=dev']) assert.equal(judge(inline(flags), { platform }), null, `${label}: ${inline(flags)}`);
    // 包んだ形の中の前置きも明示と数える。区切りの後ろの別のコマンドの -p は数えない。
    assert.equal(judge('bash -c "DATABRICKS_CONFIG_PROFILE=dev databricks bundle deploy -t dev"', { platform }), null, label);
    assert.ok(judge('bash -c "mkdir -p out && databricks bundle deploy -t dev"', { platform }), label);
  }
  // 決め事のある案件で直接書いた bundle deploy は、予備の規則を当てず役割で判定する（今までどおり）。
  assert.equal(judge('databricks bundle deploy -t stg --profile DEV', { platform: withRules }), null);
  assert.equal(judge('databricks bundle deploy -t stg', { platform: withRules }), PLATFORM_REASON.profile);
  assert.equal(judge('databricks bundle deploy -t dev', { platform: withRules }), PLATFORM_REASON.profile);
  assert.match(judge('databricks bundle deploy -t prod --profile DEV', { platform: withRules }), /役割: 本番/);
});

test('決め事のある案件でも、空のプロファイル（--profile ""・--profile=・空の前置き）は明示と数えず platform.reasons.profile で止める', () => {
  const rules = {
    schemaVersion: 1, platform: { id: 'acme', version: '1' },
    environments: [
      { id: 'dev', role: 'development', match: { workspaceHost: 'https://dev.cloud.databricks.com' }, rules: { agentMayDeploy: true, agentMayRun: true, deployBy: 'agent' } },
      { id: 'prod', role: 'production', match: { workspaceHost: 'https://prod.cloud.databricks.com' }, rules: { agentMayDeploy: false, agentMayRun: false, deployBy: 'human', route: '手順書' } },
    ],
    targets: { dev: 'dev', stg: 'dev', prod: 'prod' }, approval: { actor: 'x', decidedAt: '2026-10-04T00:00:00Z', evidence: 'y', provenance: 'z' },
  };
  const platform = { status: 'ok', rules, targetDecision, reasons: PLATFORM_REASON };
  for (const base of ['databricks bundle deploy -t dev', 'databricks bundle sync -t stg', 'databricks bundle run job -t dev', 'databricks apps deploy -t dev']) {
    for (const command of [`${base} --profile ""`, `${base} --profile ''`, `${base} --profile=`, `${base} -p ""`, `DATABRICKS_CONFIG_PROFILE= ${base}`, `DATABRICKS_CONFIG_PROFILE="" ${base}`,
      `${base} --profile "" --profile DEV`, `${base} --profile "   "`]) {
      assert.equal(judge(command, { platform }), PLATFORM_REASON.profile, command);
    }
    // 空でない値の明示は今までどおり役割で判定する（この決め事では dev・stg の配備・実行を許す）。
    for (const command of [`${base} --profile DEV`, `${base} -p DEV`, `${base} --profile=DEV`, `DATABRICKS_CONFIG_PROFILE=DEV ${base}`]) assert.equal(judge(command, { platform }), null, command);
  }
  assert.equal(judge("$env:DATABRICKS_CONFIG_PROFILE=''; databricks bundle deploy -t dev", { platform, shell: 'powershell' }), PLATFORM_REASON.profile);
});

const ACME_PLATFORM_RULES = {
  schemaVersion: 1, platform: { id: 'acme', version: '1' },
  environments: [
    { id: 'dev', role: 'development', match: { workspaceHost: 'https://dev.cloud.databricks.com' }, rules: { agentMayDeploy: true, agentMayRun: true, deployBy: 'agent' } },
    { id: 'prod', role: 'production', match: { workspaceHost: 'https://prod.cloud.databricks.com' }, rules: { agentMayDeploy: false, agentMayRun: false, deployBy: 'human', route: '手順書' } },
  ],
  targets: { dev: 'dev', stg: 'dev', prod: 'prod' }, approval: { actor: 'x', decidedAt: '2026-10-04T00:00:00Z', evidence: 'y', provenance: 'z' },
};

test('変数・置換を参照するプロファイル（$X・${X}・$(…)・バッククォート・%X%・$env:X）は、決め事の有無と主・予備の規則のどちらでも明示と数えない', () => {
  const withRules = { status: 'ok', rules: ACME_PLATFORM_RULES, targetDecision, reasons: PLATFORM_REASON };
  const variable = [
    ['bash', 'databricks bundle deploy -t dev --profile "$DATABRICKS_CONFIG_PROFILE"'], ['bash', 'databricks bundle deploy -t dev --profile $PROFILE'],
    ['bash', 'databricks bundle deploy -t dev --profile ${X}'], ['bash', 'databricks bundle deploy -t dev --profile=$X'], ['bash', 'databricks bundle run job -t dev -p "$P"'],
    ['bash', 'databricks bundle deploy -t dev --profile "$(cat profile.txt)"'], ['bash', 'databricks bundle deploy -t dev --profile `cat profile.txt`'],
    ['bash', 'databricks apps deploy -t dev --profile dev-$USER'], ['cmd', 'databricks bundle deploy -t dev --profile %PROFILE%'],
    ['powershell', 'databricks bundle deploy -t dev --profile $env:X'], ['bash', 'DATABRICKS_CONFIG_PROFILE=$X databricks bundle deploy -t dev'],
    ['bash', 'DATABRICKS_CONFIG_PROFILE="${X}" databricks bundle sync -t dev'],
  ];
  for (const [label, platform] of [...WITHOUT_RULES, ['決め事あり', withRules]]) {
    const expected = platform?.status === 'ok' ? PLATFORM_REASON.profile : null;
    for (const [shell, command] of variable) {
      const reason = judge(command, { platform, shell });
      assert.ok(reason, `${label}: ${shell}: ${command}`);
      if (expected) assert.equal(reason, expected, `${label}: ${shell}: ${command}`);
      else assert.match(reason, PROFILE_REQUIRED, `${label}: ${shell}: ${command}`);
    }
    // 予備の規則だけで判定される包み方（node -e の中の文字列）でも、変数の値・前置きは数えない。
    const inline = flags => `node -e "require('child_process').execSync('${flags}')"`;
    for (const body of ['databricks bundle deploy -t dev --profile $P --var a=1', 'databricks bundle deploy -t dev --profile %P% --var a=1', 'DATABRICKS_CONFIG_PROFILE=$P databricks bundle deploy -t dev --var a=1']) {
      assert.ok(judge(inline(body), { platform }), `${label}: ${inline(body)}`);
    }
    assert.equal(judge(inline('databricks bundle deploy -t dev --profile dev --var a=1'), { platform }), null, label);
    assert.equal(judge(inline('DATABRICKS_CONFIG_PROFILE=dev databricks bundle deploy -t dev --var a=1'), { platform }), null, label);
  }
});

test('-- の後ろの --profile は明示と数えない（決め事の有無どちらも）', () => {
  const withRules = { status: 'ok', rules: ACME_PLATFORM_RULES, targetDecision, reasons: PLATFORM_REASON };
  for (const [label, platform] of [...WITHOUT_RULES, ['決め事あり', withRules]]) {
    for (const command of ['databricks bundle run job -t dev -- --profile dev', 'databricks bundle run job -t dev -- -p dev', 'databricks bundle deploy -t dev -- --profile=dev']) {
      const reason = judge(command, { platform }) ?? '';
      if (platform?.status === 'ok') assert.equal(reason, PLATFORM_REASON.profile, `${label}: ${command}`);
      else assert.match(reason, PROFILE_REQUIRED, `${label}: ${command}`);
    }
    // -- より前の明示は今までどおり数える（-- の後ろはジョブへ渡す引数）。
    assert.equal(judge('databricks bundle run job -t dev --profile dev -- --name x', { platform }), null, label);
  }
  // 予備の規則でも、-- の後ろの --profile は数えない。
  assert.ok(judge('node -e "require(\'child_process\').execSync(\'databricks bundle deploy -t dev --var a=1 -- --profile dev\')"', { platform: null }));
});

test('予備の規則は引用符の中の ; や | で段を切らず、包んだ文字列の外の --profile は数えない', () => {
  for (const [label, platform] of WITHOUT_RULES) {
    // 止めすぎない: 変数の値の中の ; や | の後ろの --profile も同じ段として数える。
    for (const [shell, command] of [
      ['bash', 'databricks bundle deploy -t dev --var "note=a;b" --profile DEV'], ['bash', 'npx dotenv -- databricks bundle deploy -t dev --var "note=a;b" --profile DEV'],
      ['bash', 'npx dotenv -- databricks bundle deploy -t dev --var \'note=a|b\' --profile DEV'], ['bash', 'bash -c "databricks bundle deploy -t dev --var \'note=a|b\' --profile DEV"'],
      ['bash', 'bash -c "databricks bundle deploy -t dev --var \\"note=a;b\\" --profile DEV"'], ['powershell', 'pwsh -Command "databricks bundle deploy -t dev --var \'note=a;b\' --profile DEV"'],
    ]) assert.equal(judge(command, { platform, shell }), null, `${label}: ${command}`);
    // 抜け道を作らない: 包んだ文字列の外や、区切りの後ろの別のコマンドの --profile は数えない。
    for (const command of [
      'node -e "require(\'child_process\').execSync(\'databricks bundle deploy -t dev --var a=1\')" --profile dev',
      'node -e "require(\'child_process\').execSync(\'databricks bundle deploy -t dev --var a=1\'); x(\'--profile dev\')"',
      'npx dotenv -- databricks bundle deploy -t dev --var a=1; echo --profile dev',
    ]) assert.ok(judge(command, { platform }), `${label}: ${command}`);
  }
});

test('配備・実行の止める理由の例のコマンドは、プロファイルを書いてあり、決め事の無い案件の判定にそのまま渡すと通る', () => {
  const reasons = {
    appsDeploy: judge('databricks apps deploy sales -t dev --profile DEV'),
    bundleDeploy: judge('databricks bundle deploy -t prod'),
    bundleRun: judge('databricks bundle run job -t prod'),
    deployProfile: judge('databricks bundle deploy -t dev'),
  };
  for (const [name, reason] of Object.entries(reasons)) {
    assert.ok(reason, name);
    const examples = [...reason.matchAll(/例: ([^）]+)）/g)].flatMap(match => match[1].split(/、または | の後に |。/)).map(text => text.trim()).filter(text => text.startsWith('databricks '));
    assert.ok(examples.length > 0, `${name}: 例のコマンドが無い`);
    for (const example of examples) {
      assert.match(example, /--profile \S+/, `${name}: ${example}`);
      for (const [label, platform] of WITHOUT_RULES) assert.equal(judge(example, { platform }), null, `${name} ${label}: ${example}`);
    }
  }
});

test('手引き・release-work・製品の標準（DATABRICKS.md と bootstrap の写し）に決め事の無い案件のプロファイルの明示と配備の直前の validate が書かれ、LEGACY_WITHOUT_RULES を見直す記述が無い', async () => {
  const read = path => readFileSync(join(repo, path), 'utf8');
  const platformRules = read('docs/harness/operations/PLATFORM_RULES.md');
  const releaseWork = read('harness/skills/release-work/SKILL.md');
  const withoutRules = platformRules.slice(platformRules.indexOf('## 決め事が無い案件'), platformRules.indexOf('\n## ', platformRules.indexOf('## 決め事が無い案件') + 1));
  assert.match(withoutRules, /--profile/);
  assert.match(withoutRules, /DATABRICKS_CONFIG_PROFILE/);
  assert.match(withoutRules, /bundle validate/);
  assert.match(withoutRules, /決め事を作/);
  // 設計の判定の順番（開発元の docs/development/ の設計）と判断記録の照合は、配らない tests/development-docs.source.test.mjs にある。
  assert.match(releaseWork, /決め事が無い案件[^\n]*--profile/);
  assert.match(releaseWork, /決め事が無い案件[^\n]*配備の直前[^\n]*bundle validate|配備の直前[^\n]*決め事が無い案件[^\n]*validate/);
  for (const [path, text] of [['PLATFORM_RULES.md', platformRules], ['release-work', releaseWork]]) {
    assert.doesNotMatch(text, /LEGACY_WITHOUT_RULES[^\n]*見直/, path);
    assert.doesNotMatch(text, /LEGACY_WITHOUT_RULES[^\n]*で変える/, path);
    assert.doesNotMatch(text, /決め事が無い案件はこれまでどおり `-t dev` だけ/, path);
  }
  // 製品の標準（DATABRICKS.md）と、create-project が置くその写し（harness/project-bootstrap.json）も今の動きに合わせ、2 か所の文をそろえる。
  // DATABRICKS.md は案件の持ち物で更新では上書きされない（旧版から更新した案件・書き換えた案件では旧い文のまま）ため、
  // 案件では配布物の写しだけを確かめ、正本と写しの一致は開発元だけで確かめる（docs.test の FRONTEND と同じ扱い）。
  const bootstrap = JSON.parse(read('harness/project-bootstrap.json')).files['docs/product/standards/DATABRICKS.md'] ?? '';
  const source = await isHarnessSource(repo);
  const standard = source ? read('docs/product/standards/DATABRICKS.md') : null;
  for (const [path, text] of [['DATABRICKS.md', standard], ['project-bootstrap.json の写し', bootstrap]]) {
    if (text === null) continue;
    const sentence = text.split('\n').find(line => line.includes('決め事が無い案件')) ?? '';
    assert.match(sentence, /`dev` の1つだけ/, path);
    assert.match(sentence, /--profile/, path);
    assert.match(sentence, /本番らしい[^。]*止まる/, path);
    assert.doesNotMatch(sentence, /配備先の名前だけで判断する/, path);
  }
  if (source) assert.equal(bootstrap.split('\n').find(line => line.includes('決め事が無い案件')), standard.split('\n').find(line => line.includes('決め事が無い案件')));
});

// ---- 基盤の決め事（0.10.0）----
// 0.9.x の案件の中の更新の道具が新しい試験ファイルを案件のファイルと見なすため、既存の管理対象のこのファイルに置く。
// 基盤の決め事（platform.config.json）による環境判定（tools/lib/platform.mjs）と、hook・CLIとの結合。
// 配備先の名前ではなく役割で決め、
// 本番の役割はAIに許可できず、配備の前に実体（ワークスペース・カタログ・実行主体）の確認の記録が要る。
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEV_HOST = 'https://dev.cloud.databricks.com', PROD_HOST = 'https://prod.cloud.databricks.com';

function rules(overrides = {}) {
  return {
    schemaVersion: 1, platform: { id: 'acme', version: '2026-10' },
    environments: [
      { id: 'dev', role: 'development', match: { workspaceHost: DEV_HOST }, rules: { agentMayDeploy: true, agentMayRun: true, deployBy: 'agent' } },
      { id: 'prod', role: 'production', match: { workspaceHost: PROD_HOST, catalog: 'prod_sales' }, rules: { agentMayDeploy: false, agentMayRun: false, deployBy: 'human', route: 'リリース手順書' } },
    ],
    targets: { dev: 'dev', stg: 'dev', prod: 'prod' },
    approval: { actor: '利用者', decidedAt: '2026-10-04T00:00:00Z', evidence: 'work/evidence/platform/2026-10-04-decision.md', provenance: 'human-decision-record' },
    ...overrides,
  };
}
function withProduction(patch) {
  const value = rules();
  value.environments[1] = { ...value.environments[1], ...patch, rules: { ...value.environments[1].rules, ...(patch.rules ?? {}) } };
  return value;
}

async function fixture(t, { tools = false } = {}) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'harness-platform-0'));
  t.after(async () => { assert.ok(root.startsWith(`${base}${sep}`)); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, 'harness'), { recursive: true });
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  if (tools) {
    await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
    await cp(join(repository, 'harness.config.json'), join(root, 'harness.config.json'));
  }
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ schemaVersion: 1, name: 'smoke', displayName: 'smoke', initializedAt: '2026-01-01T00:00:00Z' }));
  await writeFile(join(root, 'databricks.yml'), 'bundle:\n  name: smoke\ninclude:\n  - resources/*.yml\ntargets:\n  dev:\n    mode: development\n  prod:\n    mode: production\n');
  await mkdir(join(root, 'resources'), { recursive: true });
  await writeFile(join(root, 'resources/job.yml'), 'resources:\n  jobs:\n    j:\n      name: j\n');
  return root;
}
async function passRecord(root, { target = 'dev', profile = 'DEV', vars = [] } = {}, patch = {}) {
  const fingerprint = await deploymentFingerprint(root, { target, profile, vars });
  const record = {
    schemaVersion: 1, fingerprint, target, profile, vars, environmentId: 'dev', role: 'development',
    observed: { workspaceHost: DEV_HOST, workspaceId: '1234', rootPath: '/Workspace/Users/a@x/.bundle/smoke/dev', mode: 'development', catalogs: ['dev_sales'], runAs: { kind: 'user', name: 'a@x' }, userName: 'a@x' },
    checkedAt: new Date().toISOString(), executableOverride: false, result: 'pass', ...patch,
  };
  await mkdir(join(root, CHECK_DIRECTORY), { recursive: true });
  await writeFile(join(root, CHECK_DIRECTORY, `${fingerprint}.json`), JSON.stringify(record));
  return { fingerprint, record };
}
async function quiet(action) {
  const original = console.log; const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  try { return { value: await action(), lines }; } finally { console.log = original; }
}
// 偽の databricks: 引数の先頭2語で応答を選ぶ。通信も認証もしない。
function fakeDatabricks(overrides = {}) {
  const calls = [];
  const responses = {
    'bundle validate': { bundle: { name: 'smoke', mode: 'development' }, workspace: { host: DEV_HOST, root_path: '/Workspace/Users/a@x/.bundle/smoke/dev' }, resources: { jobs: { j: { name: 'j' } } }, variables: { catalog: { value: 'dev_sales' } } },
    'auth profiles': { profiles: [{ name: 'DEV', host: DEV_HOST }, { name: 'PROD', host: PROD_HOST }] },
    'auth describe': { status: 'success', details: { host: DEV_HOST } },
    'current-user me': { userName: 'a@x' },
    'api get': { workspace_id: 1234 },
    'grants get-effective': { privilege_assignments: [{ principal: 'a@x', privileges: [{ privilege: 'USE_CATALOG' }] }] },
    'catalogs list': [{ name: 'prod_sales' }, { name: 'prod_hr' }, { name: 'dev_sales' }],
    'catalogs get': { name: 'prod_sales', owner: 'platform-admins' },
    ...overrides,
  };
  const run = (program, args, options) => {
    calls.push({ program, args, options });
    const response = responses[args.slice(0, 2).join(' ')];
    if (response === undefined) return { ok: false, status: 1, stdout: '', stderr: `unknown ${args.slice(0, 2).join(' ')}` };
    if (typeof response === 'function') return response(args);
    return { ok: true, status: 0, stdout: JSON.stringify(response), stderr: '' };
  };
  return { run, calls };
}

test('決め事の検査: 本番の床（AI不可・人が配備・経路必須）、見分け方の最低限、配備先の対応', async () => {
  assert.deepEqual(await validatePlatformRules(rules()), []);
  assert.equal(LEGACY_WITHOUT_RULES, true);
  const cases = [
    ['本番でAIの配備を許可', withProduction({ rules: { agentMayDeploy: true } }), /agentMayDeploy/],
    ['本番でAIの実行を許可', withProduction({ rules: { agentMayRun: true } }), /agentMayRun/],
    ['本番の配備主体が agent', withProduction({ rules: { deployBy: 'agent' } }), /deployBy は human/],
    ['本番に経路が無い', withProduction({ rules: { route: ' ' } }), /route/],
    ['見分け方にワークスペースが無い', (() => { const v = rules(); v.environments[0].match = { catalog: 'dev_*' }; return v; })(), /workspaceHost/],
    ['同じワークスペースを共有するのにカタログが無い', (() => { const v = rules(); v.environments[1].match = { workspaceHost: DEV_HOST }; return v; })(), /catalog が要ります/],
    ['配備先が無い環境を指す', rules({ targets: { dev: 'qa' } }), /環境「qa」がありません/],
    ['deployBy が agent なのに配備を許可していない', (() => { const v = rules(); v.environments[0].rules.agentMayDeploy = false; return v; })(), /agentMayDeploy は true/],
    ['同じIDの環境', (() => { const v = rules(); v.environments.push({ ...v.environments[0], match: { workspaceHost: 'https://x.cloud.databricks.com' } }); return v; })(), /同じID/],
    ['知らない項目', rules({ extra: 1 }), /./],
    ['HTTPSでないワークスペースのURL', (() => { const v = rules(); v.environments[0].match = { workspaceHost: 'http://dev.cloud.databricks.com' }; return v; })(), /./],
    ['利用者の判断の記録が無い', rules({ approval: undefined }), /approval/],
  ];
  for (const [label, value, pattern] of cases) {
    const errors = await validatePlatformRules(value);
    assert.ok(errors.length, label);
    assert.ok(errors.some((error) => pattern.test(error)), `${label}: ${errors.join('; ')}`);
  }
});

test('配備先の判定は名前ではなく役割で決める（stg でも開発なら許可、本番は人が配備）', () => {
  const value = rules();
  assert.equal(targetDecision(value, 'stg', 'deploy').allow, true);
  assert.equal(targetDecision(value, 'stg', 'run').allow, true);
  const prod = targetDecision(value, 'prod', 'deploy');
  assert.equal(prod.allow, false);
  assert.match(prod.reason, /役割: 本番/);
  assert.match(prod.reason, /リリース手順書/);
  assert.match(prod.reason, /回避しないでください/);
  const unknown = targetDecision(value, 'qa', 'deploy');
  assert.equal(unknown.allow, false);
  assert.match(unknown.reason, /配備先「qa」/);
  assert.equal(targetDecision(value, undefined, 'deploy').allow, false);
  const noRun = rules(); noRun.environments[0].rules.agentMayRun = false;
  assert.equal(targetDecision(noRun, 'dev', 'deploy').allow, true);
  assert.match(targetDecision(noRun, 'dev', 'run').reason, /実行は許されていません/);
});

test('実体との照合: ワークスペース・ID・カタログ・実行主体・mode。複数に当たれば曖昧（本番扱い）', () => {
  const value = rules();
  assert.equal(matchEnvironment(value, { workspaceHost: 'https://DEV.cloud.databricks.com/', catalogs: [] }).environment.id, 'dev');
  assert.equal(matchEnvironment(value, { workspaceHost: PROD_HOST, catalogs: ['prod_sales'] }).environment.id, 'prod');
  assert.equal(matchEnvironment(value, { workspaceHost: PROD_HOST, catalogs: ['dev_sales'] }).status, 'unmatched');
  assert.equal(matchEnvironment(value, { workspaceHost: PROD_HOST, catalogs: [] }).status, 'unmatched');
  assert.equal(matchEnvironment(value, { workspaceHost: 'https://other.cloud.databricks.com', catalogs: [] }).status, 'unmatched');
  const byId = rules(); byId.environments[0].match = { workspaceId: '1234', runAs: 'service-principal:sp-dev', mode: 'development' };
  const observed = { workspaceId: '1234', runAs: { kind: 'service-principal', name: 'sp-dev' }, mode: 'development', catalogs: [] };
  assert.equal(matchEnvironment(byId, observed).environment.id, 'dev');
  assert.equal(matchEnvironment(byId, { ...observed, runAs: { kind: 'user', name: 'a@x' } }).status, 'unmatched');
  assert.equal(matchEnvironment(byId, { ...observed, mode: 'production' }).status, 'unmatched');
  assert.equal(matchEnvironment(byId, { ...observed, workspaceId: '9' }).status, 'unmatched');
  const pattern = rules(); pattern.environments[1].match = { workspaceHost: DEV_HOST, catalog: 'prod_*' };
  const ambiguous = matchEnvironment(pattern, { workspaceHost: DEV_HOST, catalogs: ['prod_sales'] });
  assert.equal(ambiguous.status, 'ambiguous');
  assert.deepEqual(ambiguous.ids, ['dev', 'prod']);
});

test('指紋: Bundleの設定（include を含む）・配備先・プロファイル・変数・決め事のどれが変わっても確認は無効になる', async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules()));
  assert.deepEqual(await bundleFiles(root), ['databricks.yml', 'resources/job.yml']);
  const vars = ['b=2', 'a=1'];
  const base = await deploymentFingerprint(root, { target: 'dev', profile: 'DEV', vars });
  assert.equal(base, await deploymentFingerprint(root, { target: 'dev', profile: 'DEV', vars: ['a=1', 'b=2'] }));
  assert.notEqual(base, await deploymentFingerprint(root, { target: 'dev', profile: 'DEV', vars: [] }));
  assert.notEqual(base, await deploymentFingerprint(root, { target: 'stg', profile: 'DEV', vars }));
  assert.notEqual(base, await deploymentFingerprint(root, { target: 'dev', profile: 'DEV2', vars }));
  await writeFile(join(root, 'resources/job.yml'), 'resources:\n  jobs:\n    j:\n      name: j2\n');
  const changed = await deploymentFingerprint(root, { target: 'dev', profile: 'DEV', vars });
  assert.notEqual(base, changed);
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules({ platform: { id: 'acme', version: '2026-11' } })));
  assert.notEqual(changed, await deploymentFingerprint(root, { target: 'dev', profile: 'DEV', vars }));
  await writeFile(join(root, 'databricks.yml'), 'bundle:\n  name: smoke\ninclude:\n  - ../outside/*.yml\n');
  await assert.rejects(bundleFiles(root), /include/i);
});

test('確認の記録の照合: 無い・壊れた・指紋違い・失敗・実行ファイルの差し替え・古い・未来は無効', async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules()));
  const { fingerprint, record } = await passRecord(root);
  assert.equal((await verifyCheckRecord(root, fingerprint)).ok, true);
  assert.equal((await verifyCheckRecord(root, 'a'.repeat(64))).reason, 'missing');
  const path = join(root, CHECK_DIRECTORY, `${fingerprint}.json`);
  for (const [label, body, reason] of [
    ['壊れたJSON', '{', 'unreadable'],
    ['指紋違い', JSON.stringify({ ...record, fingerprint: 'b'.repeat(64) }), 'invalid'],
    ['実行ファイルの差し替え', JSON.stringify({ ...record, executableOverride: true }), 'invalid'],
    ['失敗の記録', JSON.stringify({ ...record, result: 'fail' }), 'invalid'],
    ['知らない項目', JSON.stringify({ ...record, extra: 1 }), 'invalid'],
    ['60分超', JSON.stringify({ ...record, checkedAt: new Date(Date.now() - 61 * 60 * 1000).toISOString() }), 'stale'],
    ['未来', JSON.stringify({ ...record, checkedAt: new Date(Date.now() + 5 * 60 * 1000).toISOString() }), 'stale'],
  ]) {
    await writeFile(path, body);
    assert.equal((await verifyCheckRecord(root, fingerprint)).reason, reason, label);
  }
});

test('hookの許可の後の照合: 包んだ形は止め、確認の記録が合えば配備の記録を書く', async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules()));
  const platform = await loadPlatformRules(root);
  assert.equal(platform.status, 'ok');
  const text = 'databricks bundle deploy -t dev --profile DEV';
  const contexts = deploymentContexts(text);
  assert.deepEqual(contexts, [{ action: 'deploy', target: 'dev', profile: 'DEV', vars: [] }]);
  assert.deepEqual(deploymentContexts('npx dotenv -- databricks bundle deploy -t dev --profile DEV'), []);
  assert.deepEqual(deploymentContexts('databricks bundle deploy -t dev -t prod --profile DEV'), []);
  assert.deepEqual(deploymentContexts('databricks bundle run -t stg --profile DEV job --var a=1', { shell: 'powershell' }), [{ action: 'run', target: 'stg', profile: 'DEV', vars: ['a=1'] }]);
  assert.deepEqual(deploymentContexts('databricks apps deploy -t dev --profile DEV'), [{ action: 'apps-deploy', target: 'dev', profile: 'DEV', vars: [] }]);
  // 包み方に関係なく探す。文言を扱うだけのコマンドとハーネス自身のコマンドは見ない。
  for (const command of ['bash -c "databricks bundle deploy -t dev --profile DEV"', '(databricks bundle deploy -t dev --profile DEV)', '$(databricks bundle deploy -t dev --profile DEV)', 'echo "databricks bundle deploy -t dev" | sh',
    'npx dotenv -- databricks bundle run job -t dev --profile DEV', 'awk "BEGIN{system(\\"databricks bundle deploy -t dev\\")}"', 'databricks bundle deploy -t dev -t stg --profile DEV']) {
    assert.deepEqual(deploymentIntents(command), { direct: [], wrapped: true }, command);
  }
  for (const command of ['grep -r "databricks bundle deploy" docs/', 'git commit -m "docs: databricks bundle deploy の手順"', 'echo databricks bundle run', 'node tools/harness.mjs log --summary "databricks bundle deploy を試した"', 'databricks bundle validate -t dev --profile DEV']) {
    assert.deepEqual(deploymentIntents(command), { direct: [], wrapped: false }, command);
  }
  const expectedDirect = { direct: [{ action: 'deploy', target: 'dev', profile: 'DEV', vars: [] }], wrapped: false };
  assert.deepEqual(deploymentIntents('databricks "bundle" deploy -t dev --profile DEV'), expectedDirect);
  assert.deepEqual(deploymentIntents('databricks bundle --profile DEV deploy -t dev'), expectedDirect);
  assert.deepEqual(deploymentIntents('databricks bundle `\n deploy -t dev --profile DEV', { shell: 'powershell' }), expectedDirect);
  assert.deepEqual(deploymentIntents('databricks bundle deploy -t dev --profile DEV && bash -c "databricks bundle run job -t dev --profile DEV"'), { ...expectedDirect, wrapped: true });
  // 環境変数で渡した変数は --var と同じ形（platform check --var と同じ指紋になる）。
  assert.deepEqual(deploymentIntents('BUNDLE_VAR_catalog=x databricks bundle deploy -t dev --profile DEV --var size=1').direct[0].vars, ['size=1', 'catalog=x']);
  assert.equal((await enforceDeployment(root, { platform, contexts: [], wrapped: true, text })).deny, PLATFORM_REASON.wrapped);
  assert.equal((await enforceDeployment(root, { platform, contexts, wrapped: true, text })).deny, PLATFORM_REASON.wrapped);
  assert.equal((await enforceDeployment(root, { platform, contexts: [], wrapped: false, text: 'git status' })).deny, null);
  assert.match((await enforceDeployment(root, { platform, contexts, wrapped: false, text })).deny, /platform check --target dev --profile DEV/);
  const { fingerprint } = await passRecord(root);
  const allowed = await enforceDeployment(root, { platform, contexts, wrapped: false, text });
  assert.equal(allowed.deny, null);
  assert.equal(allowed.records.length, 1);
  assert.match(allowed.records[0].path, /^work\/evidence\/deployments\/.*-dev\.json$/);
  const body = JSON.parse(await readFile(join(root, allowed.records[0].path), 'utf8'));
  assert.equal(body.kind, 'deployment-allowance');
  assert.equal(body.fingerprint, fingerprint);
  assert.equal(body.environmentId, 'dev');
  assert.equal(body.command, text);
  assert.match(body.result, /not observed/);
  assert.match((await enforceDeployment(root, { platform, contexts: [{ ...contexts[0], vars: ['catalog=x'] }], wrapped: false, text })).deny, /platform check/);
  assert.equal((await enforceDeployment(root, { platform: { status: 'absent' }, contexts, wrapped: false, text })).deny, null);
  // 記録の中身が今の配備先・環境と合わなければ無効（指紋が合っていても）。
  await passRecord(root, {}, { environmentId: 'prod', role: 'production' });
  assert.equal((await enforceDeployment(root, { platform, contexts, wrapped: false, text })).deny, PLATFORM_REASON.stale);
  await passRecord(root, {}, { target: 'stg' });
  assert.equal((await enforceDeployment(root, { platform, contexts, wrapped: false, text })).deny, PLATFORM_REASON.stale);
  // 許可の記録に秘密らしい変数の値は残さない。
  const secret = ['BUNDLE_VAR_token=dapi0123456789abcdef0123'];
  await passRecord(root, { vars: secret });
  const redacted = await enforceDeployment(root, { platform, contexts: [{ ...contexts[0], vars: secret }], wrapped: false, text: `${secret[0]} ${text}` });
  assert.equal(redacted.deny, null);
  const redactedBody = JSON.parse(await readFile(join(root, redacted.records[0].path), 'utf8'));
  assert.doesNotMatch(JSON.stringify(redactedBody), /dapi0123456789abcdef0123/);
  assert.match(redactedBody.vars[0], /REDACTED/);
});

test('判定の部品: 決め事がある時は役割、無い時はこれまでどおり配備先の名前。既存の拒否は決め事で解除しない', async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules()));
  const judge = (text, platform) => commandViolation(text, { cwd: root, root, platform });
  const active = { ...(await loadPlatformRules(root)), targetDecision, reasons: PLATFORM_REASON };
  assert.equal(judge('databricks bundle deploy -t stg --profile DEV', active), null);
  assert.equal(judge('databricks bundle deploy -t dev --profile DEV', active), null);
  assert.equal(judge('databricks bundle run my_job -t stg --profile DEV', active), null);
  assert.equal(judge('databricks apps deploy -t dev --profile DEV', active), null);
  assert.equal(judge('databricks bundle deploy -t dev', active), PLATFORM_REASON.profile);
  assert.match(judge('databricks bundle deploy -t prod --profile DEV', active), /役割: 本番/);
  assert.match(judge('databricks bundle deploy -t qa --profile DEV', active), /配備先「qa」/);
  for (const command of ['databricks bundle deploy -t dev --profile PROD', 'databricks bundle deploy -t dev -t stg --profile DEV', 'DATABRICKS_HOST=https://x databricks bundle deploy -t dev --profile DEV', 'databricks bundle deploy -t dev --profile DEV --var catalog=prod_sales']) {
    const reason = judge(command, active);
    assert.ok(reason, command);
    assert.doesNotMatch(reason, /決め事/, command);
  }
  assert.match(judge('databricks apps deploy sales -t dev --profile DEV', active), /Bundle/);
  assert.match(judge('databricks bundle destroy -t dev --profile DEV', active), /破棄/);
  // 包んだ形は判定の部品では通し、hook の照合（enforceDeployment）で止める。stg は包んだ形では従来の予備の規則で止まる。
  assert.equal(judge('npx dotenv -- databricks bundle deploy -t dev --profile DEV', active), null);
  assert.ok(judge('npx dotenv -- databricks bundle deploy -t stg --profile DEV', active));
  const invalid = { status: 'invalid', rules: null, errors: ['x'], targetDecision, reasons: PLATFORM_REASON };
  assert.equal(judge('databricks bundle deploy -t dev --profile DEV', invalid), PLATFORM_REASON.invalid);
  assert.ok(judge('databricks bundle deploy -t stg --profile DEV', { status: 'absent' }));
  assert.equal(judge('databricks bundle deploy -t dev --profile DEV', { status: 'absent' }), null);
  assert.equal(judge('databricks bundle deploy -t dev --profile DEV'), null);
});

test('platform check: 偽の databricks で、実体の一致・本番カタログの権限・記録の作成を確かめる', async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules()));
  const previousToken = process.env.DATABRICKS_TOKEN;
  process.env.DATABRICKS_TOKEN = 'not-a-real-token';
  t.after(() => { if (previousToken === undefined) delete process.env.DATABRICKS_TOKEN; else process.env.DATABRICKS_TOKEN = previousToken; process.exitCode = 0; });
  const fake = fakeDatabricks();
  const { value: passed } = await quiet(() => platformCheck(root, { target: 'dev', profile: 'DEV', var: ['catalog=dev_sales'] }, { run: fake.run }));
  assert.equal(passed.result, 'pass');
  assert.equal(passed.environmentId, 'dev');
  assert.equal(passed.observed.workspaceId, '1234');
  assert.equal(passed.observed.workspaceHost, DEV_HOST);
  assert.deepEqual(passed.observed.catalogs, ['dev_sales']);
  assert.deepEqual(passed.observed.runAs, { kind: 'user', name: 'a@x' });
  assert.deepEqual(passed.productionWriteChecks, [{ environment: 'prod', catalog: 'prod_sales', status: 'no-write', privileges: [] }]);
  assert.equal(passed.executableOverride, false);
  assert.equal(process.exitCode ?? 0, 0);
  assert.deepEqual(fake.calls.find((call) => call.args[0] === 'bundle').args, ['bundle', 'validate', '-t', 'dev', '--profile', 'DEV', '--var', 'catalog=dev_sales', '-o', 'json']);
  assert.ok(fake.calls.every((call) => call.program === 'databricks' && call.options.cwd === root));
  assert.ok(fake.calls.every((call) => !('DATABRICKS_TOKEN' in call.options.env)), '端末の資格情報の上書きは渡さない');
  assert.equal(passed.fingerprint, await deploymentFingerprint(root, { target: 'dev', profile: 'DEV', vars: ['catalog=dev_sales'] }));
  assert.equal((await verifyCheckRecord(root, passed.fingerprint)).ok, true);
  assert.equal((await readdir(join(root, DEPLOYMENT_RECORDS))).filter((name) => name.endsWith('-dev-check.json')).length, 1);
  const failing = async (label, overrides, options = { target: 'dev', profile: 'DEV' }, pattern) => {
    // 不合格の確認は判定用の記録を書かない（前の合格の記録が残っていると区別できないため先に消す）。
    await rm(join(root, CHECK_DIRECTORY), { recursive: true, force: true });
    const { value } = await quiet(() => platformCheck(root, options, { run: fakeDatabricks(overrides).run }));
    assert.equal(value.result, 'fail', label);
    assert.ok(value.failures.some((failure) => pattern.test(failure)), `${label}: ${value.failures.join('; ')}`);
    assert.equal(process.exitCode, 1, label); process.exitCode = 0;
    assert.equal((await verifyCheckRecord(root, value.fingerprint)).reason, 'missing', label);
  };
  await failing('解決したワークスペースが認証先と違う', { 'bundle validate': { bundle: { mode: 'development' }, workspace: { host: PROD_HOST, root_path: '/x' }, resources: {} } }, undefined, /一致しません/);
  await failing('配備フォルダーが取れない', { 'bundle validate': { bundle: { mode: 'development' }, workspace: { host: DEV_HOST }, resources: {} } }, undefined, /root_path/);
  await failing('本番カタログに書ける', { 'grants get-effective': { privilege_assignments: [{ privileges: [{ privilege: 'MODIFY' }] }] } }, undefined, /書込み系の権限（MODIFY）/);
  await failing('本番カタログの権限が不明なエラー', { 'grants get-effective': () => ({ ok: false, status: 1, stdout: '', stderr: 'connection reset' }) }, undefined, /確かめられませんでした/);
  await failing('配備先の実体が決め事と違う環境', {}, { target: 'prod', profile: 'DEV' }, /環境「prod」のはずですが、実体は環境「dev」/);
  await failing('本番カタログの所有者', { 'catalogs get': { name: 'prod_sales', owner: 'A@X' } }, undefined, /書込み系の権限（OWNER）/);
  await failing('本番カタログの所有者が自分の属するグループ', { 'current-user me': { userName: 'a@x', groups: [{ display: 'data-eng' }] }, 'catalogs get': { name: 'prod_sales', owner: 'Data-Eng' } }, undefined, /書込み系の権限（OWNER）/);
  await failing('本番カタログの所有者がワークスペース管理者のグループで自分が管理者', { 'current-user me': { userName: 'a@x', groups: [{ display: 'admins' }] }, 'catalogs get': { name: 'prod_sales', owner: '_workspace_admins_workspace_1234' } }, undefined, /書込み系の権限（OWNER）/);
  const { value: otherGroup } = await quiet(() => platformCheck(root, { target: 'dev', profile: 'DEV' }, { run: fakeDatabricks({ 'current-user me': { userName: 'a@x', groups: [{ display: 'users' }] }, 'catalogs get': { name: 'prod_sales', owner: '_workspace_admins_workspace_1234' } }).run }));
  assert.equal(otherGroup.result, 'pass');
  await failing('本番カタログの所有者が取れない（不明なエラー）', { 'catalogs get': () => ({ ok: false, status: 1, stdout: '', stderr: 'connection reset' }) }, undefined, /所有者を確かめられませんでした/);
  await failing('今の利用者の名前が取れない', { 'current-user me': {} }, undefined, /userName/);
  const { value: unreadable } = await quiet(() => platformCheck(root, { target: 'dev', profile: 'DEV' }, { run: fakeDatabricks({ 'grants get-effective': () => ({ ok: false, status: 1, stdout: '', stderr: 'Error: PERMISSION_DENIED' }) }).run }));
  assert.equal(unreadable.result, 'pass');
  assert.equal(unreadable.productionWriteChecks[0].status, 'cannot-read-treated-as-no-write');
  // 本番カタログを型で書いた時は、カタログを列挙して当たるものを1つずつ確かめる。
  const patterned = rules(); patterned.environments[1].match.catalog = 'prod_*';
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(patterned));
  const listing = fakeDatabricks();
  const { value: byPattern } = await quiet(() => platformCheck(root, { target: 'dev', profile: 'DEV' }, { run: listing.run }));
  assert.equal(byPattern.result, 'pass');
  assert.deepEqual(byPattern.productionWriteChecks.map((item) => [item.catalog, item.status]), [['prod_sales', 'no-write'], ['prod_hr', 'no-write']]);
  assert.equal(listing.calls.filter((call) => call.args[0] === 'catalogs' && call.args[1] === 'list').length, 1);
  assert.deepEqual(listing.calls.filter((call) => call.args[0] === 'grants').map((call) => call.args[3]), ['prod_sales', 'prod_hr']);
  await failing('型に当たる本番カタログに書ける', { 'grants get-effective': (args) => ({ ok: true, status: 0, stderr: '', stdout: JSON.stringify({ privilege_assignments: args[3] === 'prod_hr' ? [{ privileges: [{ privilege: 'CREATE TABLE' }] }] : [] }) }) }, undefined, /prod_hr に書込み系の権限（CREATE TABLE）/);
  await failing('カタログの一覧が取れない', { 'catalogs list': () => ({ ok: false, status: 1, stdout: '', stderr: 'connection reset' }) }, undefined, /catalogs list/);
  const { value: none } = await quiet(() => platformCheck(root, { target: 'dev', profile: 'DEV' }, { run: fakeDatabricks({ 'catalogs list': [{ name: 'dev_sales' }] }).run }));
  assert.equal(none.result, 'pass');
  assert.equal(none.productionWriteChecks[0].status, 'no-matching-catalog');
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules()));
  await assert.rejects(platformCheck(root, { target: 'dev', profile: 'DEV', var: ['token=dapi0123456789abcdef0123'] }, { run: fake.run }), /秘密/);
  await assert.rejects(platformCheck(root, { target: 'qa', profile: 'DEV' }, { run: fake.run }), /配備先「qa」/);
  await assert.rejects(platformCheck(root, { target: 'dev' }, { run: fake.run }), /--profile/);
  await assert.rejects(platformCheck(root, { target: 'dev', profile: 'DEV', var: 'oops' }, { run: fake.run }), /名前=値/);
  await assert.rejects(platformCheck(root, { target: 'dev', profile: 'DEV', databricks_command: 'node' }, { run: fake.run }), /差し替え/);
  process.env.HARNESS_DATABRICKS_COMMAND = 'node';
  try { await assert.rejects(platformCheck(root, { target: 'dev', profile: 'DEV' }, { run: fake.run }), /差し替え/); } finally { delete process.env.HARNESS_DATABRICKS_COMMAND; }
  await assert.rejects(platformCheck(root, { target: 'dev', profile: 'DEV' }, { run: fakeDatabricks({ 'auth describe': { status: 'success', account_id: '1', details: { host: DEV_HOST } } }).run }), /認証を確認できません/);
  await rm(join(root, 'platform.config.json'));
  await assert.rejects(platformCheck(root, { target: 'dev', profile: 'DEV' }, { run: fake.run }), /platform init/);
});

test('platform init / update / import: 利用者の判断の記録を伴い、決め事の変更の記録を残す。本番の許可や秘密は書けない', async (t) => {
  const root = await fixture(t);
  const input = { platform: { id: 'acme', version: '2026-10' }, environments: rules().environments, targets: rules().targets };
  await writeFile(join(root, 'input.json'), JSON.stringify(input));
  await assert.rejects(platformInit(root, { file: 'input.json' }), /--actor/);
  await assert.rejects(platformInit(root, { actor: 'x', evidence: 'y' }), /--file/);
  const { value: created } = await quiet(() => platformInit(root, { file: 'input.json', actor: '利用者', evidence: 'work/evidence/platform/2026-10-04-decision.md' }));
  assert.equal(created.status, 'ok');
  assert.equal(created.source.kind, 'local');
  assert.equal(created.approval.actor, '利用者');
  const written = JSON.parse(await readFile(join(root, 'platform.config.json'), 'utf8'));
  assert.equal(written.approval.evidence, 'work/evidence/platform/2026-10-04-decision.md');
  assert.match(written.approval.provenance, /not authenticated/);
  assert.ok((await readdir(join(root, DECISION_RECORDS))).some((name) => /-platform-init\.json$/.test(name)));
  await assert.rejects(platformInit(root, { file: 'input.json', actor: 'x', evidence: 'y' }), /既にあります/);
  await writeFile(join(root, 'bad.json'), JSON.stringify({ ...input, environments: withProduction({ rules: { agentMayDeploy: true } }).environments }));
  await assert.rejects(platformUpdate(root, { file: 'bad.json', actor: 'x', evidence: 'y' }), /agentMayDeploy/);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'platform.config.json'), 'utf8')).environments, input.environments);
  await writeFile(join(root, 'next.json'), JSON.stringify({ targets: { dev: 'dev', prod: 'prod' } }));
  const { value: updated } = await quiet(() => platformUpdate(root, { file: 'next.json', actor: '利用者', evidence: 'work/evidence/platform/2026-10-05-decision.md' }));
  assert.deepEqual(updated.targets, { dev: 'dev', prod: 'prod' });
  assert.equal(updated.environments.length, 2);
  assert.ok((await readdir(join(root, DECISION_RECORDS))).some((name) => /-platform-update\.json$/.test(name)));
  await mkdir(join(root, 'shared'), { recursive: true });
  const sharedBytes = Buffer.from(JSON.stringify(input));
  await writeFile(join(root, 'shared/platform.json'), sharedBytes);
  await assert.rejects(platformImport(root, { source: 'shared/platform.json', sha256: 'c'.repeat(64), actor: 'x', evidence: 'y' }), /指紋が一致しません/);
  await assert.rejects(platformImport(root, { source: 'shared/platform.json', sha256: 'short', actor: 'x', evidence: 'y' }), /--sha256/);
  const { value: imported } = await quiet(() => platformImport(root, { source: 'shared/platform.json', sha256: sha256(sharedBytes), actor: '利用者', evidence: 'z', targets: JSON.stringify({ stg: 'dev' }) }));
  assert.equal(imported.source.kind, 'import');
  assert.equal(imported.source.sha256, sha256(sharedBytes));
  assert.equal(imported.targets.stg, 'dev');
  await writeFile(join(root, 'secret.json'), JSON.stringify({ ...input, platform: { id: 'acme', version: 'token=abcdef123456' } }));
  await assert.rejects(platformUpdate(root, { file: 'secret.json', actor: 'x', evidence: 'y' }), /secret/i);
  assert.match(await platformStatusLine(root), /基盤の決め事: acme（環境 dev=開発・prod=本番。AIが配備できる環境: dev）/);
});

test('hook: 決め事の有無で配備・実行の判定が変わり、確認の記録で通り、設定は保護される', async (t) => {
  const root = await fixture(t, { tools: true });
  await installWorkloadCatalog(root);
  const run = (action, payload, provider = 'claude', env = {}) => {
    const result = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), action, '--provider', provider], {
      cwd: root, encoding: 'utf8', shell: false, timeout: 20_000, input: JSON.stringify(payload),
      env: { ...process.env, HARNESS_LOOP_ID: '', HARNESS_SESSION_ID: '', DATABRICKS_CONFIG_PROFILE: '', DATABRICKS_HOST: '', ...env },
    });
    assert.equal(result.status, 0, result.stderr);
    const output = result.stdout.trim() ? JSON.parse(result.stdout) : {};
    return { output, decision: output.hookSpecificOutput?.permissionDecision ?? output.permissionDecision ?? 'allow', reason: output.hookSpecificOutput?.permissionDecisionReason ?? output.permissionDecisionReason ?? '' };
  };
  const policy = (command, provider = 'claude') => run('policy', provider === 'claude' ? { tool_name: 'Bash', tool_input: { command } } : { toolName: 'powershell', toolArgs: { command } }, provider);
  const context = () => run('context', {}).output.additionalContext ?? '';
  // 決め事なし: これまでどおり配備先の名前で判断し、未設定を知らせる。
  assert.match(context(), /基盤の決め事: 未設定/);
  assert.equal(policy('databricks bundle deploy -t dev --profile DEV').decision, 'allow');
  assert.equal(policy('databricks bundle deploy -t prod --profile PROD').decision, 'deny');
  assert.equal(policy('databricks bundle deploy -t stg --profile DEV').decision, 'deny');
  assert.match(run('route', { prompt: '本番へ配備して公開したい' }).output.additionalContext, /基盤の決め事: 未設定/);
  assert.doesNotMatch(run('route', { prompt: '売上表の列幅を広げて' }).output.additionalContext, /基盤の決め事/);
  for (const payload of [
    { tool_name: 'Write', tool_input: { file_path: 'platform.config.json', content: '{}' } },
    { tool_name: 'Edit', tool_input: { file_path: join(root, 'platform.config.json'), old_string: 'a', new_string: 'b' } },
  ]) assert.equal(run('policy', payload).decision, 'deny');
  assert.equal(policy('echo {} > platform.config.json').decision, 'deny');
  assert.equal(policy('Set-Content platform.config.json "{}"', 'copilot').decision, 'deny');
  // 決め事あり。
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules(), null, 2));
  assert.match(context(), /基盤の決め事: acme（環境 dev=開発・prod=本番。AIが配備できる環境: dev）/);
  assert.match(run('route', { prompt: '本番へ配備して公開したい' }).output.additionalContext, /基盤の決め事: acme/);
  let result = policy('databricks bundle deploy -t dev');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /プロファイルを明示/);
  result = policy('databricks bundle deploy -t dev --profile DEV');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /platform check --target dev --profile DEV/);
  result = policy('databricks bundle deploy -t prod --profile DEV');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /役割: 本番/); assert.match(result.reason, /リリース手順書/);
  result = policy('databricks bundle deploy -t qa --profile DEV');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /配備先「qa」/);
  result = policy('databricks bundle deploy -t stg --profile DEV');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /platform check --target stg/);
  for (const command of ['databricks bundle deploy -t dev --profile PROD', 'DATABRICKS_HOST=https://x databricks bundle deploy -t dev --profile DEV', 'databricks bundle deploy -t dev -t stg --profile DEV']) {
    result = policy(command);
    assert.equal(result.decision, 'deny', command); assert.doesNotMatch(result.reason, /platform check/, command);
  }
  result = policy('npx dotenv -- databricks bundle deploy -t dev --profile DEV');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /包まず/);
  result = policy('databricks bundle deploy -t dev --profile DEV', 'copilot');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /platform check/);
  result = policy('databricks bundle run -t dev --profile DEV my_job');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /platform check/);
  result = policy('databricks bundle destroy -t dev --profile DEV');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /破棄/);
  assert.equal(policy('git status').decision, 'allow');
  assert.equal(policy('node tools/harness.mjs platform show').decision, 'allow');
  assert.equal(policy('node tools/harness.mjs platform check --target dev --profile DEV').decision, 'allow');
  // 確認の記録があれば通り、配備の記録が書かれる。
  const { fingerprint, record } = await passRecord(root);
  assert.equal(policy('databricks bundle deploy -t dev --profile DEV').decision, 'allow');
  const records = (await readdir(join(root, DEPLOYMENT_RECORDS))).filter((name) => /-dev\.json$/.test(name));
  assert.equal(records.length, 1);
  const body = JSON.parse(await readFile(join(root, DEPLOYMENT_RECORDS, records[0]), 'utf8'));
  assert.equal(body.fingerprint, fingerprint); assert.equal(body.environmentId, 'dev'); assert.match(body.result, /not observed/);
  result = policy('databricks bundle deploy -t dev --profile DEV --var catalog=x');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /platform check/);
  await writeFile(join(root, 'resources/job.yml'), 'resources:\n  jobs:\n    j:\n      name: j2\n');
  result = policy('databricks bundle deploy -t dev --profile DEV');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /platform check/);
  await writeFile(join(root, 'resources/job.yml'), 'resources:\n  jobs:\n    j:\n      name: j\n');
  await writeFile(join(root, CHECK_DIRECTORY, `${fingerprint}.json`), JSON.stringify({ ...record, checkedAt: new Date(Date.now() - 61 * 60 * 1000).toISOString() }));
  result = policy('databricks bundle deploy -t dev --profile DEV');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /古い/);
  await writeFile(join(root, CHECK_DIRECTORY, `${fingerprint}.json`), JSON.stringify({ ...record, executableOverride: true }));
  assert.equal(policy('databricks bundle deploy -t dev --profile DEV').decision, 'deny');
  assert.equal(run('policy', { tool_name: 'Edit', tool_input: { file_path: 'platform.config.json', old_string: 'a', new_string: 'b' } }).decision, 'deny');
  // 名前が dev でも対応する環境が本番なら止める。引用符・旗の位置・行の継続で決め事の読込みを逃れられない。
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules({ targets: { dev: 'prod', sandbox: 'dev' } }), null, 2));
  for (const [command, provider] of [['databricks bundle deploy -t dev --profile DEV', 'claude'], ['databricks "bundle" deploy -t dev --profile DEV', 'claude'], ['databricks bundle --profile DEV deploy -t dev', 'claude'], ['databricks bundle `\n deploy -t dev --profile DEV', 'copilot']]) {
    result = policy(command, provider);
    assert.equal(result.decision, 'deny', command); assert.match(result.reason, /役割: 本番/, command);
  }
  result = policy('databricks "bundle" deploy -t dev');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /プロファイルを明示/);
  result = policy('databricks bundle deploy -t sandbox --profile DEV');
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /platform check --target sandbox/);
  // 文言だけのコマンドは止めない。シェルらしくない道具名でも確認の記録を照合する。自律ループは決め事を変えられない。
  for (const [command, provider] of [['grep -r "databricks bundle deploy" docs/', 'claude'], ['git commit -m "docs: databricks bundle deploy の手順"', 'claude'], ['echo databricks bundle deploy', 'claude'], ['Select-String "databricks apps deploy" docs\\*.md', 'copilot'], ['node tools/harness.mjs log --summary "databricks bundle deploy を試した"', 'claude']]) {
    assert.equal(policy(command, provider).decision, 'allow', command);
  }
  result = run('policy', { tool_name: 'mcp__desktop__run', tool_input: { command: 'databricks bundle deploy -t sandbox --profile DEV' } });
  assert.equal(result.decision, 'deny'); assert.match(result.reason, /platform check/);
  for (const command of ['node tools/harness.mjs platform update --file x.json --actor a --evidence b', 'npm run harness -- platform init --file x.json --actor a --evidence b', 'node tools/harness.mjs "platform" import --source s.json --sha256 x --actor a --evidence b', 'cd tools && node harness.mjs platform init --file x.json --actor a --evidence b']) {
    result = run('policy', { tool_name: 'Bash', tool_input: { command } }, 'claude', { HARNESS_LOOP_ID: 'loop-1' });
    assert.equal(result.decision, 'deny', command); assert.match(result.reason, /自律ループ/, command);
  }
  assert.equal(policy('node tools/harness.mjs platform update --file x.json --actor a --evidence b').decision, 'allow');
  assert.equal(run('policy', { tool_name: 'Bash', tool_input: { command: 'npm run harness -- platform show' } }, 'claude', { HARNESS_LOOP_ID: 'loop-1' }).decision, 'allow');
  // 包んだ形は止める（bash -c は 0.8.3 からの予備の規則が先に当たることがあり、理由はどちらでもよい）。
  for (const command of ['(databricks bundle deploy -t sandbox --profile DEV)', 'bash -c "databricks bundle deploy -t sandbox --profile DEV"', 'echo "databricks bundle deploy -t sandbox --profile DEV" | sh']) {
    result = policy(command);
    assert.equal(result.decision, 'deny', command); assert.match(result.reason, /包まず|Bundleの配備/, command);
  }
  // 決め事が読めない・本番を許可している: 本番扱いで止める。
  for (const body of ['{ broken', JSON.stringify(withProduction({ rules: { agentMayDeploy: true } }))]) {
    await writeFile(join(root, 'platform.config.json'), body);
    result = policy('databricks bundle deploy -t dev --profile DEV');
    assert.equal(result.decision, 'deny'); assert.match(result.reason, /読めないか形が違う/);
    assert.match(context(), /基盤の決め事: 読めません/);
  }
});

test('CLI: platform show / init / check / context が同じ入口から使える', async (t) => {
  const root = await fixture(t, { tools: true });
  const run = (args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 30_000, env: { ...process.env, HARNESS_DATABRICKS_COMMAND: '' } });
  let result = run(['platform', 'show']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'absent');
  result = run(['platform', 'check', '--target', 'dev', '--profile', 'DEV']);
  assert.notEqual(result.status, 0); assert.match(result.stderr, /platform init/);
  await writeFile(join(root, 'input.json'), JSON.stringify({ platform: { id: 'acme', version: '2026-10' }, environments: rules().environments, targets: rules().targets }));
  result = run(['platform', 'init', '--file', 'input.json', '--actor', '利用者', '--evidence', 'work/evidence/platform/2026-10-04-decision.md']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /decisionRecord/);
  result = run(['platform', 'show']);
  assert.equal(JSON.parse(result.stdout).platformId, 'acme');
  result = run(['platform', 'show', '--json']);
  assert.notEqual(result.status, 0);
  result = run(['platform', 'check', '--target', 'dev', '--profile', 'DEV', '--databricks-command', 'node']);
  assert.notEqual(result.status, 0); assert.match(result.stderr, /差し替え/);
  result = run(['platform', 'bogus']);
  assert.notEqual(result.status, 0);
  result = run(['context']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /基盤の決め事: acme/);
  result = run(['help']);
  assert.match(result.stdout, /platform init\|update/);
});

// ---- 止める所の追加（--no-verify と hook の迂回、クラスターの起動、配備スクリプト）----
const GIT_HOOKS = /Gitのhook/;
const CLUSTER = /クラスターの起動/;

test('--no-verify と hook の迂回（core.hooksPath の差し替え）を、包んだ形も含めて止める', () => {
  const deniedGit = [
    'git commit --no-verify -m x', 'git commit -n -m x', 'git commit -anm x', 'git -C app push --no-verify origin f', 'git merge --no-verify f', 'git pull --no-verify',
    'git rebase --no-verify main', 'git -c core.hooksPath=/dev/null commit -m x', 'git config core.hooksPath /dev/null', 'GIT_CONFIG_PARAMETERS="\'core.hooksPath=x\'" git commit -m x',
    'bash -c "git commit --no-verify -m x"', 'git rebase -x "git commit --amend --no-verify --no-edit" main',
    // 略記・am の -n（git am -h: -n, --no-verify）・ほかの差し替えの書き方
    'git commit --no-veri -m x', 'git am -n patch.mbox', 'git am --no-verify patch.mbox', 'git commit -m x --no-verify', 'git commit -vn -m x',
    'git -c core.hooksPath=x push origin f', 'git -c CORE.HOOKSPATH=x commit -m x', 'git --config-env=core.hooksPath=HOOKS commit -m x', 'git --config-env core.hooksPath=HOOKS commit -m x',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x', 'export GIT_CONFIG_PARAMETERS="\'core.hooksPath=x\'" && git push origin f',
    'git config --local core.hooksPath /dev/null', 'git config --global core.hooksPath x', 'git config set core.hooksPath x', 'git config --unset core.hooksPath', 'git config --worktree core.hooksPath x',
    'npx dotenv -- git commit --no-verify -m x', 'sh -c "git push --no-verify origin f"',
  ];
  for (const command of deniedGit) assert.match(judge(command) ?? '', GIT_HOOKS, command);
  for (const command of ['git commit --no-verify -m x', 'git -c core.hooksPath=/dev/null commit -m x', '$env:GIT_CONFIG_PARAMETERS="\'core.hooksPath=x\'"; git commit -m x', 'pwsh -Command "git commit -n -m x"']) {
    assert.match(judge(command, { shell: 'powershell' }) ?? '', GIT_HOOKS, command);
  }
  const reason = judge('git commit --no-verify -m x');
  assert.match(reason, /別のコマンド・API・スクリプトで行ったり/);
});

test('dry-run・no-stat・文言・検索・読み取りの --no-verify や core.hooksPath は止めない', () => {
  const allowedGit = [
    'git push -n origin f', 'git push --dry-run', 'git merge -n f', 'git rebase -n main', 'git commit -m "--no-verify を止める"', 'git commit -mn', 'git commit --verbose -m x',
    'git log --grep=--no-verify', 'grep -rn -- "--no-verify" docs', 'git config --get core.hooksPath',
    // 通常の操作
    'git config get core.hooksPath', 'git config --list', 'git config user.name x', 'git commit -F msg.txt', 'git commit --amend --no-edit', 'git merge --no-ff f', 'git pull --rebase',
    'git am patch.mbox', 'git commit -m -n', 'git commit -C HEAD', 'git -C app status', 'git commit -m "core.hooksPath の説明"', 'rg -n "core.hooksPath" docs',
  ];
  for (const command of allowedGit) assert.equal(judge(command), null, command);
  for (const command of ['git push -n origin f', 'git commit -m "--no-verify を止める"', 'git config --get core.hooksPath']) assert.equal(judge(command, { shell: 'powershell' }), null, command);
});

// 決め事の形ごとの判定用の部品（hook が渡す形）。
function clusterPlatform(clusterRule) {
  const value = rules();
  if (clusterRule !== undefined) value.environments[0].rules.agentMayStartCluster = clusterRule;
  return { status: 'ok', rules: value, targetDecision, reasons: PLATFORM_REASON };
}
const clusterStarts = [
  'databricks clusters start 0123-abc --profile DEV', 'databricks clusters create --json @cluster.json --profile DEV', 'databricks clusters edit --json @cluster.json --profile DEV',
  'databricks clusters restart 0123-abc --profile DEV', 'databricks clusters resize 0123-abc --num-workers 4 --profile DEV', 'databricks --profile DEV clusters start 0123-abc',
  'databricks api post /api/2.0/clusters/start --json \'{"cluster_id":"0123-abc"}\' --profile DEV', 'databricks api post /api/2.1/clusters/create --json @cluster.json --profile DEV',
  'curl -X POST https://adb-1.azuredatabricks.net/api/2.0/clusters/start -d \'{"cluster_id":"0123-abc"}\'', 'curl -H "Authorization: Bearer $T" -d \'{"cluster_id":"x"}\' https://x/api/2.0/clusters/restart',
  'npx dotenv -- databricks clusters start 0123-abc', 'npx dotenv -- databricks clusters start 0123-abc --profile DEV', 'bash -c "databricks clusters start 0123-abc --profile DEV"',
];
const clusterStartsPowerShell = ['Invoke-RestMethod -Method Post -Uri https://x/api/2.0/clusters/start -Body \'{"cluster_id":"x"}\'', 'irm -Method Post https://x/api/2.1/clusters/edit -Body x', '$r = databricks clusters start 0123-abc --profile DEV'];

test('クラスターの起動・作成・変更は、決め事なし・読めない・欄なし・false のどれでも止める', () => {
  const invalid = { status: 'invalid', rules: null, errors: ['x'], targetDecision, reasons: PLATFORM_REASON };
  for (const [label, platform] of [['決め事なし（ハーネス本体を含む）', null], ['absent', { status: 'absent' }], ['読めない', invalid], ['欄なし', clusterPlatform()], ['false', clusterPlatform(false)]]) {
    for (const command of clusterStarts) assert.match(judge(command, { platform }) ?? '', CLUSTER, `${label}: ${command}`);
    for (const command of clusterStartsPowerShell) assert.match(judge(command, { shell: 'powershell', platform }) ?? '', CLUSTER, `${label}: ${command}`);
  }
  // 決め事で true でも、プロファイルの明示なし・本番らしいプロファイル・接続先の差し替え・REST の直接の呼び出しは止める。
  const permitted = clusterPlatform(true);
  for (const command of ['databricks clusters start 0123-abc', 'databricks clusters start 0123-abc --profile PROD', 'databricks clusters start 0123-abc -p prod-ws', 'DATABRICKS_CONFIG_PROFILE=PROD databricks clusters start 0123-abc',
    'DATABRICKS_HOST=https://x databricks clusters start 0123-abc --profile DEV', 'databricks clusters start 0123-abc --profile DEV --host https://x', 'databricks clusters start 0123-abc --profile ""',
    'curl -X POST https://x/api/2.0/clusters/start -d \'{"cluster_id":"x"}\'', 'databricks api post /api/2.0/clusters/start --json x']) {
    assert.match(judge(command, { platform: permitted }) ?? '', CLUSTER, command);
  }
  assert.match(judge('Invoke-RestMethod -Method Post -Uri https://x/api/2.0/clusters/start -Body x', { shell: 'powershell', platform: permitted }) ?? '', CLUSTER);
  // 理由は費用と待ちを伝え、サーバーレスか利用者への確認を案内する。
  const reason = judge('databricks clusters start 0123-abc --profile DEV');
  assert.match(reason, /費用/); assert.match(reason, /サーバーレス/); assert.match(reason, /利用者に確かめて/); assert.match(reason, /agentMayStartCluster/);
});

test('クラスターの読み取りは止めず、決め事で許した開発の環境ではプロファイルを明示した起動を通す', () => {
  for (const platform of [null, { status: 'absent' }, clusterPlatform(), clusterPlatform(true)]) {
    for (const command of ['databricks clusters list', 'databricks clusters get 0123-abc --profile DEV', 'databricks clusters spark-versions', 'databricks clusters list-node-types --profile DEV',
      'databricks api get /api/2.0/clusters/get?cluster_id=x', 'curl https://x/api/2.0/clusters/list']) assert.equal(judge(command, { platform }), null, command);
    assert.equal(judge('$r = databricks clusters list', { shell: 'powershell', platform }), null);
  }
  const permitted = clusterPlatform(true);
  for (const command of ['databricks clusters start x --profile DEV', 'databricks clusters start 0123-abc --profile DEV', 'DATABRICKS_CONFIG_PROFILE=DEV databricks clusters restart 0123-abc',
    'databricks api post /api/2.0/clusters/start --json \'{"cluster_id":"x"}\' --profile DEV', 'databricks --profile product-dev clusters create --json @cluster.json']) {
    assert.equal(judge(command, { platform: permitted }), null, command);
  }
  assert.equal(judge('$r = databricks clusters start x --profile DEV', { shell: 'powershell', platform: permitted }), null);
  // 本番の環境だけに true を書いた決め事は形の検査で invalid になる（形の検査の試験で確かめる）。判定の部品に渡されても、本番の環境の true は数えない。
  const productionOnly = clusterPlatform(); productionOnly.rules.environments[1].rules.agentMayStartCluster = true;
  assert.match(judge('databricks clusters start x --profile DEV', { platform: productionOnly }) ?? '', CLUSTER);
});

test('agentMayStartCluster は任意の真偽値。本番では true にできず、platform init / update で残り、欄の無い決め事は ok のまま', async (t) => {
  assert.deepEqual(await validatePlatformRules(rules()), []);
  const permitted = rules(); permitted.environments[0].rules.agentMayStartCluster = true;
  assert.deepEqual(await validatePlatformRules(permitted), []);
  const off = rules(); off.environments[0].rules.agentMayStartCluster = false; off.environments[1].rules.agentMayStartCluster = false;
  assert.deepEqual(await validatePlatformRules(off), []);
  const production = await validatePlatformRules(withProduction({ rules: { agentMayStartCluster: true } }));
  assert.ok(production.some((error) => /agentMayStartCluster/.test(error)), production.join('; '));
  const typed = rules(); typed.environments[0].rules.agentMayStartCluster = 'yes';
  assert.ok((await validatePlatformRules(typed)).length);
  const root = await fixture(t);
  await writeFile(join(root, 'input.json'), JSON.stringify({ platform: { id: 'acme', version: '2026-11' }, environments: permitted.environments, targets: permitted.targets }));
  const { value: created } = await quiet(() => platformInit(root, { file: 'input.json', actor: '利用者', evidence: 'work/evidence/platform/2026-11-04-decision.md' }));
  assert.equal(created.environments.find((item) => item.id === 'dev').agentMayStartCluster, true);
  assert.equal(created.environments.find((item) => item.id === 'prod').agentMayStartCluster, false);
  assert.equal(JSON.parse(await readFile(join(root, 'platform.config.json'), 'utf8')).environments[0].rules.agentMayStartCluster, true);
  const decisions = async (kind) => Promise.all((await readdir(join(root, DECISION_RECORDS))).filter((name) => name.endsWith(`-platform-${kind}.json`)).map(async (name) => JSON.parse(await readFile(join(root, DECISION_RECORDS, name), 'utf8'))));
  assert.equal((await decisions('init'))[0].environments.find((item) => item.id === 'dev').agentMayStartCluster, true);
  assert.match(await platformStatusLine(root), /AIがクラスターを起動できる環境: dev/);
  // 配備先だけを変える update では環境をそのまま写すので、値が残る。
  await writeFile(join(root, 'next.json'), JSON.stringify({ targets: { dev: 'dev', prod: 'prod' } }));
  await quiet(() => platformUpdate(root, { file: 'next.json', actor: '利用者', evidence: 'work/evidence/platform/2026-11-05-decision.md' }));
  const updated = JSON.parse(await readFile(join(root, 'platform.config.json'), 'utf8'));
  assert.equal(updated.environments[0].rules.agentMayStartCluster, true);
  assert.deepEqual(updated.targets, { dev: 'dev', prod: 'prod' });
  const loaded = await loadPlatformRules(root);
  assert.equal(loaded.status, 'ok');
  assert.equal(judge('databricks clusters start x --profile DEV', { platform: { ...loaded, targetDecision, reasons: PLATFORM_REASON } }), null);
  // 本番に true を書く update は通らず、決め事は変わらない。
  await writeFile(join(root, 'bad.json'), JSON.stringify({ environments: withProduction({ rules: { agentMayStartCluster: true } }).environments }));
  await assert.rejects(platformUpdate(root, { file: 'bad.json', actor: 'x', evidence: 'y' }), /agentMayStartCluster/);
  assert.equal(JSON.parse(await readFile(join(root, 'platform.config.json'), 'utf8')).environments[1].rules.agentMayStartCluster, undefined);
  // 欄の無い既存の決め事は ok のまま（起動は止まる）。
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules()));
  assert.equal((await loadPlatformRules(root)).status, 'ok');
  assert.match(await platformStatusLine(root), /AIがクラスターを起動できる環境: なし/);
});

// 一時フォルダーに package.json を置き、hook と同じ形の読み手を渡す。
async function scriptsProject(t, packages) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'harness-scripts-0'));
  t.after(async () => { assert.ok(root.startsWith(`${base}${sep}`)); await rm(root, { recursive: true, force: true }); });
  for (const [path, body] of Object.entries(packages)) {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), typeof body === 'string' ? body : JSON.stringify(body));
  }
  const readScripts = (directory) => {
    const path = join(directory, 'package.json');
    if (!existsSync(path)) return { status: 'absent' };
    try { const value = JSON.parse(readFileSync(path, 'utf8')); return { status: 'ok', scripts: value.scripts ?? {} }; } catch { return { status: 'invalid' }; }
  };
  return { root, readScripts };
}
const deployScripts = {
  'package.json': { scripts: {
    'deploy:dev': 'databricks bundle deploy -t dev --profile DEV', 'deploy': 'databricks bundle deploy -t prod --profile PROD', 'deploy:quiet': 'databricks bundle deploy -t prod',
    'deploy:prodprofile': 'databricks bundle deploy -t dev --profile PROD', 'build': 'tsc -p .', 'prebuild': 'rimraf dist', 'release': 'echo ok', 'postrelease': 'databricks bundle deploy -t prod',
    'ship': 'npm run ship:inner', 'ship:inner': 'npm run ship:deep', 'ship:deep': 'databricks bundle deploy -t prod', 'teardown': 'databricks bundle destroy -t dev --profile DEV',
    'cluster': 'databricks clusters start 0123-abc --profile DEV', 'loop:a': 'npm run loop:b', 'loop:b': 'npm run loop:a', 'self': 'npm run self',
    'level1': 'npm run level2', 'level2': 'npm run level3', 'level3': 'databricks bundle deploy -t dev --profile DEV',
    'deep1': 'npm run deep2', 'deep2': 'npm run deep3', 'deep3': 'npm run deep4', 'deep4': 'echo deep', 'test': 'node --test', 'wrapped': 'dotenv -- databricks bundle deploy -t prod',
    'harness:deploy': 'databricks bundle deploy -t prod', 'cd:deploy': 'cd apps/x && npm run deploy',
  } },
  'apps/x/package.json': { scripts: { deploy: 'databricks bundle deploy -t prod --profile PROD', 'deploy:dev': 'databricks bundle deploy -t dev --profile DEV' } },
  'broken/package.json': '{ "scripts": ',
};

test('package.json のスクリプトの中の databricks のコマンドを、直接書いた時と同じ規則で判定する', async (t) => {
  const { root, readScripts } = await scriptsProject(t, deployScripts);
  const scripts = (text, options = {}) => commandViolation(text, { cwd: root, readScripts, ...options });
  const denied = [
    'npm run deploy', 'npm run deploy:quiet', 'npm run deploy:prodprofile', 'npm run deploy:dev -- -t prod', 'npm run deploy:dev -- --profile PROD', 'DATABRICKS_CONFIG_PROFILE=PROD npm run deploy:dev',
    'export DATABRICKS_CONFIG_PROFILE=PROD && npm run deploy:dev', 'npm run release', 'npm run ship', 'npm --prefix apps/x run deploy', 'npm --prefix=apps/x run deploy', 'cd apps/x && npm run deploy',
    '(cd apps/x && npm run deploy)', 'bash -c "cd apps/x && npm run deploy"', 'yarn deploy', 'yarn run deploy', 'yarn --cwd apps/x deploy', 'pnpm run deploy', 'pnpm -C apps/x run deploy', 'pnpm --dir apps/x run deploy',
    'bun run deploy', 'npx dotenv -- npm run deploy', 'npm run teardown', 'npm run cluster', 'npm run loop:a', 'npm run self', 'npm run deep1', 'npm run wrapped', 'npm run harness:deploy', 'npm run cd:deploy',
    'npm run-script deploy', 'npm run --silent deploy', 'npm --prefix broken run deploy', 'npm --prefix broken test', 'cd broken && npm run anything', 'BUNDLE_VAR_catalog=prod_sales npm run deploy:dev',
  ];
  // どれも展開した中身で止まる（読み手を渡さない従来の判定では通っていた）。
  for (const command of denied) {
    assert.match(scripts(command) ?? '', /package\.json のスクリプト「/, command);
    assert.equal(commandViolation(command, { cwd: root }), null, `展開しなければ通る: ${command}`);
  }
  for (const command of ['npm run deploy', 'cd apps\\x; npm run deploy', '$env:DATABRICKS_CONFIG_PROFILE="PROD"; npm run deploy:dev']) assert.match(scripts(command, { shell: 'powershell' }) ?? '', /package\.json のスクリプト「/, command);
  // 理由はスクリプトの名前と、中身に当てた規則を示す。
  assert.match(scripts('npm run deploy'), /package\.json のスクリプト「deploy」の中身で判定しました。本番、または配備先/);
  assert.match(scripts('npm run teardown'), /破棄/);
  assert.match(scripts('npm run cluster'), CLUSTER);
  assert.match(scripts('npm run loop:a'), /循環/);
  assert.match(scripts('npm run deep1'), /深すぎる/);
  assert.match(scripts('npm --prefix broken run deploy'), /JSON として読めない/);
  // 決め事のある案件: 判定の部品は役割で判定し（dev は通す）、包んだ配備として hook の照合で止める（deploymentIntents の wrapped）。
  const platform = { status: 'ok', rules: rules(), targetDecision, reasons: PLATFORM_REASON };
  assert.equal(scripts('npm run deploy:dev', { platform }), null);
  assert.match(scripts('npm run deploy', { platform }) ?? '', /./);
  assert.deepEqual(deploymentIntents('npm run deploy:dev', { cwd: root, readScripts }), { direct: [], wrapped: true });
  assert.deepEqual(deploymentIntents('cd apps/x && npm run deploy:dev', { cwd: root, readScripts }), { direct: [], wrapped: true });
  assert.deepEqual(deploymentIntents('npx dotenv -- npm run level1', { cwd: root, readScripts }), { direct: [], wrapped: true });
  assert.deepEqual(deploymentIntents('npm run build', { cwd: root, readScripts }), { direct: [], wrapped: false });
  assert.deepEqual(deploymentIntents('npm run deploy:dev'), { direct: [], wrapped: false }, '読み手が無ければ展開しない');
});

test('開発への配備・databricks の無いスクリプト・無い名前・package.json の無い場所・pnpm の組込みは止めない', async (t) => {
  const { root, readScripts } = await scriptsProject(t, deployScripts);
  const scripts = (text, options = {}) => commandViolation(text, { cwd: root, readScripts, ...options });
  for (const command of ['npm run deploy:dev', 'npm run build', 'npm test', 'npm t', 'npm run x', 'pnpm deploy', 'npm run level1', 'npm --prefix apps/x run deploy:dev', 'cd apps/x && npm run deploy:dev',
    'npm ci', 'npm install', 'yarn install', 'yarn add left-pad', 'npm test -- --grep deploy', 'npm run harness:check']) {
    assert.equal(scripts(command), null, command);
  }
  assert.equal(scripts('npm run deploy:dev', { shell: 'powershell' }), null);
  // package.json の無い場所（既存のケース）と、読み手を渡さない判定では展開しない。
  const empty = await scriptsProject(t, {});
  assert.equal(commandViolation('npm run deploy:dev', { cwd: empty.root, readScripts: empty.readScripts }), null);
  assert.equal(commandViolation('npm run deploy', { cwd: root }), null);
  assert.equal(judge('npm run deploy:dev'), null);
});

// 場所を変える旗の位置、run を省いた pnpm・bun、スクリプトの中の hook の迂回。
const runnerScripts = {
  'package.json': { scripts: {
    'pdeploy': 'databricks bundle deploy -t prod --profile PROD', 'start': 'databricks bundle deploy -t prod', 'test': 'databricks bundle destroy -t dev --profile DEV',
    'stop': 'databricks apps stop x --profile DEV', 'deploy': 'databricks bundle deploy -t prod', 'build': 'databricks bundle deploy -t prod', 'dev:ok': 'databricks bundle deploy -t dev --profile DEV',
    'nv': 'git commit --no-verify -m x', 'hp': 'git config core.hooksPath /dev/null', 'nvenv': 'GIT_CONFIG_PARAMETERS="\'core.hooksPath=x\'" git push origin f', 'nvnest': 'npm run nv',
    'clean': 'git clean -fdx', 'reset': 'git reset --hard', 'hpread': 'git config core.hooksPath', 'commit': 'git commit -m x',
  } },
  'apps/x/package.json': { scripts: { 'onlyx': 'databricks bundle deploy -t prod --profile PROD', 'deploy:dev': 'databricks bundle deploy -t dev --profile DEV' } },
  'restart/package.json': { scripts: { 'restart': 'echo ok', 'start': 'databricks bundle deploy -t prod' } },
};

test('--prefix・-C・--dir・--cwd はスクリプト名の前でも後ろでも読む場所を決め、旗の値をスクリプト名と取り違えない', async (t) => {
  const { root, readScripts } = await scriptsProject(t, runnerScripts);
  const scripts = (text, options = {}) => commandViolation(text, { cwd: root, readScripts, ...options });
  const denied = [
    'npm run --prefix apps/x onlyx', 'npm run onlyx --prefix apps/x', 'npm run onlyx --prefix=apps/x', 'npm run onlyx -C apps/x', 'npm --prefix apps/x run onlyx', 'npm run-script --prefix=apps/x onlyx',
    'pnpm run onlyx --dir apps/x', 'pnpm --dir apps/x onlyx', 'pnpm onlyx --dir=apps/x', 'pnpm -C apps/x onlyx', 'pnpm onlyx -C apps/x', 'pnpm run --dir apps/x onlyx',
    'yarn onlyx --cwd apps/x', 'yarn --cwd=apps/x onlyx', 'yarn run onlyx --cwd apps/x', 'bun run onlyx --cwd apps/x', 'bun --cwd apps/x onlyx', 'bun --cwd=apps/x run onlyx',
    'npm run --prefix apps/x deploy:dev -- -t prod', 'npm run --loglevel warn --prefix apps/x onlyx',
  ];
  for (const command of denied) assert.match(scripts(command) ?? '', /package\.json のスクリプト「onlyx」|package\.json のスクリプト「deploy:dev」/, command);
  for (const command of ['npm run onlyx --prefix apps/x', 'pnpm --dir apps/x onlyx']) assert.match(scripts(command, { shell: 'powershell' }) ?? '', /package\.json のスクリプト「onlyx」/, command);
  // 開発への配備は場所を変えても通す。旗の値（apps/x）は名前として読まない。
  for (const command of ['npm run --prefix apps/x deploy:dev', 'npm run deploy:dev --prefix apps/x', 'pnpm --dir apps/x deploy:dev', 'yarn deploy:dev --cwd=apps/x', 'npm run onlyx', 'npm run --prefix apps/x']) {
    assert.equal(scripts(command), null, command);
  }
  // 決め事のある案件では、場所を変えて呼んだ配備も包んだ配備（wrapped）になる。
  for (const command of ['npm run deploy:dev --prefix apps/x', 'npm run --prefix apps/x deploy:dev', 'pnpm --dir apps/x deploy:dev', 'pnpm deploy:dev -C apps/x', 'bun --cwd apps/x deploy:dev']) {
    assert.deepEqual(deploymentIntents(command, { cwd: root, readScripts }), { direct: [], wrapped: true }, command);
  }
  assert.deepEqual(deploymentIntents('npm run deploy:dev', { cwd: root, readScripts }), { direct: [], wrapped: false }, '作業フォルダーの package.json に deploy:dev は無い');
});

// スクリプト名の後ろの場所の旗は、pnpm・bun・yarn ではスクリプトへ渡り、旗の無い場所のスクリプトが走る。
const trailingScripts = {
  'package.json': { scripts: { deploy: 'databricks bundle deploy -t prod --profile PROD', build: 'tsc' } },
  'apps/web/package.json': { scripts: { deploy: 'databricks bundle deploy -t dev --profile DEV', 'deploy:dev': 'databricks bundle deploy -t dev --profile DEV', build: 'tsc' } },
};

test('スクリプト名の後ろの場所の旗は、旗の先と旗の無い場所の両方で判定する', async (t) => {
  const { root, readScripts } = await scriptsProject(t, trailingScripts);
  const scripts = (text, options = {}) => commandViolation(text, { cwd: root, readScripts, ...options });
  // 作業フォルダーの deploy は本番配備、apps/web の deploy は開発配備。旗の先だけを見ると通ってしまう形。
  const denied = ['pnpm run deploy --dir apps/web', 'pnpm run deploy -C apps/web', 'pnpm run deploy --dir=apps/web', 'bun run deploy --cwd apps/web', 'bun run deploy --cwd nowhere',
    'yarn deploy --cwd apps/web', 'yarn run deploy --cwd apps/web', 'npm run deploy --prefix apps/web', 'bun deploy --cwd apps/web', 'pnpm run deploy --dir apps/web --silent'];
  for (const command of denied) assert.match(scripts(command) ?? '', /package\.json のスクリプト「deploy」の中身で判定しました/, command);
  for (const command of ['pnpm run deploy --dir apps/web', 'bun run deploy --cwd apps/web']) assert.match(scripts(command, { shell: 'powershell' }) ?? '', /package\.json のスクリプト「deploy」/, command);
  // 名前の前の旗は、その場所だけを判定する（apps/web の開発配備は通す）。旗の先・旗の無い場所のどちらも開発配備なら通す。
  for (const command of ['pnpm --dir apps/web run deploy', 'pnpm -C apps/web deploy:dev', 'bun --cwd apps/web run deploy', 'yarn --cwd apps/web deploy', 'npm --prefix apps/web run deploy',
    'pnpm run deploy:dev --dir apps/web', 'bun run build --cwd apps/web', 'pnpm build --dir apps/web']) {
    assert.equal(scripts(command), null, command);
  }
  // 決め事のある案件: 旗の無い場所の配備も包んだ配備（wrapped）になる（旗の先が無い場所でも）。
  for (const command of ['pnpm run deploy --dir apps/web', 'bun run deploy --cwd nowhere', 'yarn deploy --cwd apps/web']) {
    assert.deepEqual(deploymentIntents(command, { cwd: root, readScripts }), { direct: [], wrapped: true }, command);
  }
  const platform = { status: 'ok', rules: rules(), targetDecision, reasons: PLATFORM_REASON };
  assert.match(scripts('pnpm run deploy --dir apps/web', { platform }) ?? '', /package\.json のスクリプト「deploy」/);
  assert.deepEqual(deploymentIntents('pnpm run build --dir apps/web', { cwd: root, readScripts }), { direct: [], wrapped: false });
});

test('npm・pnpm の install-test 系は test のスクリプトを展開する', async (t) => {
  const { root, readScripts } = await scriptsProject(t, runnerScripts);
  const scripts = (text, options = {}) => commandViolation(text, { cwd: root, readScripts, ...options });
  // runnerScripts の test は databricks bundle destroy。
  for (const command of ['npm it', 'npm install-test', 'npm cit', 'npm install-ci-test', 'npm clean-install-test', 'npm sit', 'pnpm it', 'pnpm install-test', 'npm --prefix apps/x it --prefix .']) {
    assert.match(scripts(command) ?? '', /package\.json のスクリプト「test」の中身で判定しました。Bundleの破棄/, command);
  }
  // test の無い場所・ほかの install は展開しない。
  for (const command of ['npm --prefix apps/x it', 'pnpm --dir apps/x install-test', 'npm install', 'npm ci', 'pnpm install', 'pnpm i']) assert.equal(scripts(command), null, command);
});

test('run を省いた pnpm・bun と、pnpm の start・test・stop・restart はスクリプトを展開する', async (t) => {
  const { root, readScripts } = await scriptsProject(t, runnerScripts);
  const scripts = (text, options = {}) => commandViolation(text, { cwd: root, readScripts, ...options });
  const denied = ['pnpm pdeploy', 'bun pdeploy', 'pnpm start', 'pnpm test', 'pnpm t', 'pnpm tst', 'pnpm stop', 'pnpm restart', 'pnpm build', 'pnpm --silent pdeploy', 'pnpm dev:ok -- -t prod', 'bun dev:ok -- --profile PROD',
    'cd apps/x; pnpm onlyx', 'cd apps/x && bun onlyx', 'npm restart', 'npm stop'];
  for (const command of denied) assert.match(scripts(command) ?? '', /package\.json のスクリプト「/, command);
  assert.match(scripts('cd apps\\x; pnpm onlyx', { shell: 'powershell' }) ?? '', /package\.json のスクリプト「onlyx」/);
  assert.match(scripts('pnpm stop'), /停止/);
  // 組込みのコマンド（pnpm deploy・bun test・bun build など）と、scripts に無い名前は展開しない。
  for (const command of ['pnpm deploy', 'pnpm deploy --filter app out', 'bun test', 'bun build ./index.ts', 'pnpm install', 'pnpm i', 'pnpm add left-pad', 'bun install', 'bun add left-pad', 'pnpm exec tsc',
    'pnpm dlx create-vite', 'bun x tsc', 'pnpm dev:ok', 'bun dev:ok', 'pnpm nothing', 'bun nothing', 'pnpm', 'bun']) {
    assert.equal(scripts(command), null, command);
  }
  // restart: npm は restart があればそれだけ、pnpm は stop・restart・start を実行する。
  const restart = (command) => commandViolation(command, { cwd: join(root, 'restart'), readScripts });
  assert.equal(restart('npm restart'), null);
  assert.match(restart('pnpm restart') ?? '', /package\.json のスクリプト「restart」/);
  // 決め事のある案件: run を省いた配備も包んだ配備（wrapped）になる。pnpm deploy は組込みなので展開しない。
  assert.deepEqual(deploymentIntents('pnpm dev:ok', { cwd: root, readScripts }), { direct: [], wrapped: true });
  assert.deepEqual(deploymentIntents('bun pdeploy', { cwd: root, readScripts }), { direct: [], wrapped: true });
  assert.deepEqual(deploymentIntents('pnpm deploy', { cwd: root, readScripts }), { direct: [], wrapped: false });
});

// PowerShell・cmd は Linux・macOS でも \ を区切りとして扱う。場所の旗・cd の行き先の \ を区切りとして読み、どの OS でも同じ場所で判定する。
// （POSIX の node の解決は Windows の手元では真似られないので、部品そのものは tests/shell-parse.test.mjs で確かめる）
test('PowerShell・cmd の場所の旗と cd の行き先の \\ を区切りとして読み、bash の判定は変えない', async (t) => {
  const deploy = await scriptsProject(t, deployScripts), runner = await scriptsProject(t, runnerScripts);
  const at = ({ root, readScripts }) => (text, options = {}) => commandViolation(text, { cwd: root, readScripts, ...options });
  const deployAt = at(deploy), runnerAt = at(runner);
  for (const command of ['npm --prefix apps\\x run deploy', 'npm --prefix=apps\\x run deploy', 'npm --prefix .\\apps\\x run deploy', 'cd .\\apps\\x; npm run deploy', 'Set-Location apps\\x; npm run deploy',
    'Push-Location -Path apps\\x; npm run deploy', 'cd -LiteralPath:apps\\x; npm run deploy', 'pwsh -Command "cd apps\\x; npm run deploy"']) {
    assert.match(deployAt(command, { shell: 'powershell' }) ?? '', /package\.json のスクリプト「deploy」/, command);
  }
  for (const command of ['pnpm --dir apps\\x onlyx', 'pnpm -C apps\\x onlyx', 'pnpm onlyx --dir=apps\\x', 'yarn --cwd apps\\x onlyx', 'bun --cwd=apps\\x run onlyx', 'npm run onlyx --prefix .\\apps\\x', 'cd apps\\x; pnpm onlyx']) {
    assert.match(runnerAt(command, { shell: 'powershell' }) ?? '', /package\.json のスクリプト「onlyx」/, command);
  }
  // cmd も同じ（npm は Windows では cmd でスクリプトを実行する）。
  for (const command of ['cd /d apps\\x && npm run deploy', 'npm --prefix apps\\x run deploy']) assert.match(deployAt(command, { shell: 'cmd' }) ?? '', /package\.json のスクリプト「deploy」/, command);
  // PowerShell の cmdlet（Set-Location）は、bash として読んだ時も PowerShell の決まりで行き先を読む。
  assert.match(runnerAt('Set-Location apps\\x; pnpm onlyx') ?? '', /package\.json のスクリプト「onlyx」/);
  // 開発への配備は、\ で書いた場所でも通す（場所を取り違えて止めすぎない）。
  for (const command of ['npm --prefix apps\\x run deploy:dev', 'cd apps\\x; npm run deploy:dev', 'Set-Location .\\apps\\x; npm run deploy:dev']) assert.equal(deployAt(command, { shell: 'powershell' }), null, command);
  assert.deepEqual(deploymentIntents('cd apps\\x; npm run deploy:dev', { shell: 'powershell', cwd: deploy.root, readScripts: deploy.readScripts }), { direct: [], wrapped: true });
  // bash の判定（止める・通す）は変えない。
  for (const command of ['npm --prefix apps/x run deploy', 'cd apps/x && npm run deploy', 'npm run deploy']) assert.match(deployAt(command) ?? '', /package\.json のスクリプト「/, command);
  for (const command of ['npm --prefix apps/x run deploy:dev', 'cd apps/x && npm run deploy:dev', 'npm run build']) assert.equal(deployAt(command), null, command);
});

// Set-Location の -名前:値・長いパスの接頭辞で書いた行き先と、シェルごとのエスケープで区切りを隠した本番の配備を読む。
test('-名前:値・長いパスの接頭辞の cd の行き先と、エスケープで隠した区切りを読み、止めすぎない', async (t) => {
  // apps/y は本番でない scripts だけを持つ（npm は package.json の無い場所から親へさかのぼるので、行き先には package.json を置く）。
  const { root, readScripts } = await scriptsProject(t, { ...runnerScripts, 'apps/y/package.json': { scripts: { deploy: 'echo dev', build: 'tsc' } } });
  const scripts = (text, options = {}) => commandViolation(text, { cwd: root, readScripts, ...options });
  const slashRoot = root.replaceAll('\\', '/');
  // apps/x にだけある onlyx が止まれば、行き先を読めている（最上位の package.json に onlyx は無い）。
  for (const command of ['Set-Location -LiteralP:apps\\x; npm run onlyx', 'Set-Location -PSPath:apps\\x; npm run onlyx', 'Set-Location -LP:apps\\x; npm run onlyx', 'Set-Location -Path:.\\apps\\x; npm run onlyx',
    'Push-Location -LiteralPath:apps\\x; npm run onlyx', 'Set-Location -l:apps\\x; npm run onlyx', `cd "\\\\?\\${root}\\apps\\x"; npm run onlyx`, `cd "\\\\.\\${root}\\apps\\x"; npm run onlyx`,
    `Set-Location -LiteralPath:"\\\\?\\${root}\\apps\\x"; npm run onlyx`, `cd //?/${slashRoot}/apps/x; npm run onlyx`, `cd //./${slashRoot}/apps/x; npm run onlyx`]) {
    assert.match(scripts(command, { shell: 'powershell' }) ?? '', /package\.json のスクリプト「onlyx」/, command);
  }
  // PowerShell の cmdlet は bash として読んだ時も同じ。cmd の cd も接頭辞を外す。
  assert.match(scripts('Set-Location -LiteralP:apps\\x; npm run onlyx') ?? '', /package\.json のスクリプト「onlyx」/);
  assert.match(scripts(`cd /d "\\\\?\\${root}\\apps\\x" && npm run onlyx`, { shell: 'cmd' }) ?? '', /package\.json のスクリプト「onlyx」/);
  // エスケープで区切りを隠した本番の配備（bash の \" と \'、PowerShell の `" と "C:\dir\"、cmd の ^" と "a\"）も止める。
  for (const [shell, command] of [['bash', 'echo \\"; databricks bundle deploy -t prod; echo \\"'], ['bash', "echo \\'; databricks bundle deploy -t prod; echo \\'"],
    ['powershell', 'echo `"; databricks bundle deploy -t prod; echo `"'], ['powershell', 'echo "C:\\dir\\"; databricks bundle deploy -t prod; echo "x"'], ['powershell', 'echo "a`" ; "; databricks bundle deploy -t prod'],
    ['cmd', 'echo ^" & databricks bundle deploy -t prod & echo ^"'], ['cmd', 'echo "a\\" & databricks bundle deploy -t prod']]) {
    assert.ok(judge(command, { shell }), `${shell}: ${command}`);
  }
  // 止めすぎない: 本番でない scripts だけの package.json がある場所へ移った後の npm run deploy（最上位の deploy は本番なので、行き先を読めていなければ止まる）と、引用符の中の記号。
  for (const command of [`cd "\\\\?\\${root}\\apps\\y"; npm run deploy`, 'Set-Location -LiteralPath:apps\\y; npm run deploy', 'Set-Location -PSPath:apps\\x; npm run deploy:dev',
    'Set-Location -L:apps\\y; npm run deploy', `cd \\\\.\\${root}\\apps\\y; npm run deploy`]) {
    assert.equal(scripts(command, { shell: 'powershell' }), null, command);
  }
  // Set-Location に -Force は無く（5.1 で NamedParameterNotFound、場所は動かない）、最上位の本番の deploy が走るので止める。
  assert.ok(scripts('Set-Location -Force:$true -LiteralPath:apps\\y; npm run deploy', { shell: 'powershell' }), 'Set-Location -Force:$true -LiteralPath:apps\\y');
  for (const [shell, command] of [['powershell', 'echo "a\\\\b; databricks bundle deploy -t prod"'], ['powershell', 'echo "x`"; databricks bundle deploy -t prod"'], ['bash', 'echo "a\\"; databricks bundle deploy -t prod"'],
    ['cmd', 'echo "a^ & databricks bundle deploy -t prod"'],
    // bash の $'…' と PowerShell の Unicode の引用符で書いた開発の配備先は dev と読む（止めすぎない）。
    ['bash', "databricks bundle deploy -t $'dev' --profile DEV"], ['bash', 'databricks bundle deploy -t $"dev" --profile DEV'],
    ['powershell', 'databricks bundle deploy -t ‘dev’ --profile DEV'], ['powershell', 'databricks bundle deploy -t “dev” --profile DEV']]) {
    assert.equal(judge(command, { shell }), null, `${shell}: ${command}`);
  }
});

// bash の $'…'（ANSI-C の引用。中の \' では閉じない）と、PowerShell の Unicode の引用符（‘ ’ ‚ ‛ と “ ” „）で区切りを隠させない。
test("bash の $'…'・$\"…\" と PowerShell の Unicode の引用符で隠した本番の配備・破壊的な Git 操作を、単独の時と同じく止める", () => {
  const hidden = ['databricks bundle deploy -t prod', 'git push --force'];
  for (const command of hidden) for (const shell of ['bash', 'powershell']) assert.ok(judge(command, { shell }), `単独: ${shell}: ${command}`);
  // bash の $'\'' は ' 1 文字。コマンド置換の中の $'\')' も ) で閉じない。
  for (const command of hidden) {
    for (const text of [`echo $'\\''; ${command}; echo $'\\''`, `echo $(echo $'\\')'; ${command})`, `echo $$'a\\'; ${command}; #'`]) {
      assert.ok(judge(text, { shell: 'bash' }), `bash: ${text}`);
      if (command.startsWith('databricks')) {
        const intents = deploymentIntents(text, { shell: 'bash' });
        assert.ok(intents.direct.some(intent => intent.target === 'prod') || intents.wrapped, `配備の意図: ${text}`);
      }
    }
  }
  // PowerShell の Unicode の引用符（類の中の混在を含む）。
  const forms = [["'", '‘'], ["'", '’'], ["'", '‚'], ["'", '‛'], ['‘', "'"], ['"', '“'], ['"', '”'], ['"', '„'], ['“', '"']];
  for (const command of hidden) for (const [open, close] of forms) assert.ok(judge(`echo ${open}${close}; ${command}; #'`, { shell: 'powershell' }), `powershell: ${open}${close} ${command}`);
  // 引用した語の値（$'…'・$"…"・\xHH）を読む。
  for (const text of ["git push $'--force'", 'git push $"--force"', "git push $'\\x2d-force'", "databricks bundle deploy -t $'prod'", "databricks bundle deploy -t $'\\x70rod'", 'databricks bundle deploy -t $"prod"']) {
    assert.ok(judge(text, { shell: 'bash' }), `bash: ${text}`);
  }
  for (const text of ['git push ‘--force’', 'databricks bundle deploy -t ‘prod’', "databricks bundle deploy -t “prod'", 'databricks bundle deploy -t „prod”']) {
    assert.ok(judge(text, { shell: 'powershell' }), `powershell: ${text}`);
  }
  // bash は $'…' の値を最初の NUL で切る（$'--force\0' は --force）。旗の後ろに NUL を足しても、旗だけの時と同じく止める。
  for (const [text, plain] of [["git push origin $'--force\\0'", 'git push origin --force'], ["git push $'-f\\0'", 'git push -f'], ["git reset $'--hard\\0'", 'git reset --hard'],
    ["git push origin $'--force\\x00'", 'git push origin --force'], ["git push origin $'--force\\c@x'", 'git push origin --force']]) {
    assert.ok(judge(plain, { shell: 'bash' }), `単独: ${plain}`);
    assert.ok(judge(text, { shell: 'bash' }), `bash: ${text}`);
  }
  // \$ の後ろの '\' は普通の一重引用で閉じるので、後ろのコマンドは実行される。
  for (const command of hidden) assert.ok(judge(`echo \\$'\\'; ${command}; #'`, { shell: 'bash' }), `bash: \\$' ${command}`);
  // bash と cmd では Unicode の引用符は普通の文字（一重引用の中の ‘ で閉じない）。
  assert.equal(judge("echo '‘; databricks bundle deploy -t prod; #'", { shell: 'bash' }), null);
  assert.equal(judge('echo "“ & databricks bundle deploy -t prod & ”"', { shell: 'cmd' }), null);
});

// npm は package.json の無い場所から親へさかのぼり、最初に見つかった package.json のスクリプトを実行する。
// cd の行き先が無ければ cd は失敗し、後ろの npm は元の場所で走る。最上位の deploy は本番配備、apps/x は無害、apps/y は空のフォルダー、apps/z は無い。
const traversalScripts = {
  'package.json': { scripts: { deploy: 'databricks bundle deploy -t prod' } },
  'apps/x/package.json': { scripts: { deploy: 'echo harmless' } },
};
const isDirectoryOnDisk = path => { try { return statSync(path).isDirectory(); } catch { return false; } };
async function traversalProject(t) {
  const project = await scriptsProject(t, traversalScripts);
  await mkdir(join(project.root, 'apps', 'y'), { recursive: true });
  return { ...project, isDirectory: isDirectoryOnDisk };
}
// シェルとして成り立つ形だけを、シェルごとに並べる（cmd の ; は区切りではなく、PowerShell の ( … ) は ; を受け付けない）。
const traversalDenied = root => ({
  bash: ['cd apps/y; npm run deploy', 'cd apps/z; npm run deploy', 'cd apps/z && npm run deploy', 'cd apps/z || npm run deploy', 'cd apps/z & npm run deploy', 'cd apps/z\nnpm run deploy',
    '(cd apps/y; npm run deploy)', 'cd package.json; npm run deploy', 'cd ../zzz; npm run deploy', 'cd apps/x/typo; npm run deploy', 'cd $X; npm run deploy', 'cd ~; npm run deploy',
    'cd -; npm run deploy', 'popd; npm run deploy', `cd ~; cd ${root.replaceAll('\\', '/')}; npm run deploy`],
  powershell: ['cd apps/y; npm run deploy', 'cd apps\\z; npm run deploy', 'cd apps\\z || npm run deploy', 'cd apps\\z\nnpm run deploy', `cd "\\\\?\\${root}\\apps\\y"; npm run deploy`,
    'Set-Location -LiteralPath:apps\\y; npm run deploy', 'Set-Location apps\\z; npm run deploy', 'cd package.json; npm run deploy', 'cd ..\\zzz; npm run deploy', 'cd apps\\x\\typo; npm run deploy',
    'cd $X; npm run deploy', 'Pop-Location; npm run deploy', `cd ~; cd "${root}"; npm run deploy`],
  cmd: ['cd apps\\z & npm run deploy', 'cd apps\\z && npm run deploy', 'cd apps\\z || npm run deploy', 'cd apps\\z\nnpm run deploy', 'pushd apps\\z & npm run deploy', 'cd /d apps\\z & npm run deploy',
    'cd /d apps\\y & npm run deploy', 'cd package.json & npm run deploy', 'cd apps\\x\\typo & npm run deploy', 'cd %X% & npm run deploy', 'popd & npm run deploy'],
});

test('package.json の無い場所・行き先の無い cd の後の npm run deploy は、さかのぼった先と元の場所で判定して止める（bash・PowerShell・cmd）', async (t) => {
  const { root, readScripts, isDirectory } = await traversalProject(t);
  const options = { cwd: root, readScripts, isDirectory };
  for (const [shell, commands] of Object.entries(traversalDenied(root))) {
    for (const command of commands) {
      assert.match(commandViolation(command, { ...options, shell }) ?? '', /package\.json のスクリプト「deploy」の中身で判定しました。本番/, `${shell}: ${command}`);
      // 決め事のある案件の照合（包んだ配備）と、決め事を読む手がかりも同じ形で配備を拾う。
      assert.deepEqual(deploymentIntents(command, { ...options, shell }), { direct: [], wrapped: true }, `${shell}: ${command}`);
      assert.equal(scriptsMentionDatabricks(command, { ...options, shell }), true, `${shell}: ${command}`);
    }
  }
  // 作業フォルダー（hook の cwd）が package.json の無い apps/y でも、さかのぼって最上位の deploy を判定する。
  for (const shell of ['bash', 'powershell', 'cmd']) {
    const here = { cwd: join(root, 'apps', 'y'), readScripts, isDirectory, shell };
    assert.match(commandViolation('npm run deploy', here) ?? '', /package\.json のスクリプト「deploy」/, shell);
    assert.deepEqual(deploymentIntents('npm run deploy', here), { direct: [], wrapped: true }, shell);
    assert.equal(scriptsMentionDatabricks('npm run deploy', here), true, shell);
  }
  // 元の場所が分からない（cwd が無い）時も、絶対パスの cd の行き先は解決して判定する。
  assert.match(commandViolation(`cd ${root.replaceAll('\\', '/')}; npm run deploy`, { readScripts, isDirectory }) ?? '', /package\.json のスクリプト「deploy」/);
  // 存在を確かめられない cd が続いて場所の候補が多すぎる時は、強めに倒して止める（長い入力でも候補は上限で打ち切る）。
  const many = `${Array.from({ length: 200 }, (_, index) => `cd nope${index}`).join('; ')}; npm run build`;
  assert.match(commandViolation(many, options) ?? '', /場所の候補が多すぎる/);
});

test('存在する場所への cd・祖先にも package.json の無い場所・isDirectory を渡さない呼び出しは止めすぎない', async (t) => {
  const { root, readScripts, isDirectory } = await traversalProject(t);
  const options = { cwd: root, readScripts, isDirectory };
  // apps/x は存在し、無害な deploy を持つ（cd は成功するので元の場所は判定しない）。
  for (const [shell, command] of [['bash', 'cd apps/x; npm run deploy'], ['bash', 'cd apps/x && npm run deploy'], ['powershell', 'cd apps\\x; npm run deploy'], ['powershell', 'Set-Location -LiteralPath:apps\\x; npm run deploy'],
    ['cmd', 'cd apps\\x && npm run deploy'], ['cmd', 'cd /d apps\\x & npm run deploy'], ['bash', `cd ${join(root, 'apps', 'x').replaceAll('\\', '/')}; npm run deploy`], ['bash', '(cd apps/x; npm run deploy)']]) {
    assert.equal(commandViolation(command, { ...options, shell }), null, `${shell}: ${command}`);
    assert.deepEqual(deploymentIntents(command, { ...options, shell }), { direct: [], wrapped: false }, `${shell}: ${command}`);
    assert.equal(scriptsMentionDatabricks(command, { ...options, shell }), false, `${shell}: ${command}`);
  }
  assert.equal(commandViolation('npm run deploy', { cwd: join(root, 'apps', 'x'), readScripts, isDirectory }), null);
  // その場所にも祖先にも package.json が無い（読み手がどこでも absent を返す）場所の npm run deploy:dev は通し、根までさかのぼって打ち切る。
  const visited = [];
  const nowhere = directory => { visited.push(directory); return { status: 'absent' }; };
  const start = join(root, 'a', 'b');
  assert.equal(commandViolation('npm run deploy:dev', { cwd: start, readScripts: nowhere, isDirectory }), null);
  assert.equal(visited[0], start);
  assert.equal(dirname(visited.at(-1)), visited.at(-1), '根（親が自分自身）までさかのぼる');
  assert.deepEqual(deploymentIntents('npm run deploy:dev', { cwd: start, readScripts: nowhere, isDirectory }), { direct: [], wrapped: false });
  assert.equal(scriptsMentionDatabricks('npm run deploy:dev', { cwd: start, readScripts: nowhere, isDirectory }), false);
  // isDirectory を渡さない呼び出しは今までどおり cd の行き先だけを判定する（行き先の apps/x/typo からさかのぼった apps/x の deploy は無害）。
  assert.equal(commandViolation('cd apps/x/typo; npm run deploy', { cwd: root, readScripts }), null);
  assert.equal(commandViolation('cd apps/x; npm run deploy', { cwd: root, readScripts }), null);
  // 存在するフォルダーへの cd が続くだけなら候補は増えない（候補の上限で止まらない）。
  const hops = `${Array.from({ length: 50 }, () => 'cd apps/x; cd ../..').join('; ')}; cd apps/x; npm run deploy`;
  assert.equal(commandViolation(hops, options), null);
});

test('popd・Pop-Location・cd - の後は、それまでに通った場所（pushd・cd の前の場所）でも判定して止める', async (t) => {
  const { root, readScripts, isDirectory } = await traversalProject(t);
  const options = { cwd: root, readScripts, isDirectory };
  // apps/x は存在し無害な deploy を持つ。戻った先の最上位の deploy は本番配備。
  const denied = {
    bash: ['pushd apps/x && npm ci && popd && npm run deploy', 'pushd apps/x; popd; npm run deploy', 'cd apps/x; cd -; npm run deploy', 'cd apps/x && cd - && npm run deploy',
      'cd apps/x; cd $X; npm run deploy', 'cd apps/x; cd ~; npm run deploy', '(pushd apps/x; popd; npm run deploy)', 'pushd apps/x; (popd; npm run deploy)',
      // pushd +N・-N（スタックの回転）は行き先の分からない移動として、戻りうる場所すべてで判定する。
      'pushd apps/x; pushd +1; npm run deploy', 'pushd apps/x && pushd +1 && npm run deploy', 'pushd apps/x; pushd -0; npm run deploy',
      'pushd apps/x; popd +1; npm run deploy', 'pushd apps/x; popd -0; npm run deploy'],
    powershell: ['cd apps/x; cd -; npm run deploy', 'Push-Location apps\\x; Pop-Location; npm run deploy', 'Push-Location apps\\x; npm ci; Pop-Location; npm run deploy',
      'Set-Location apps\\x; popl; npm run deploy', 'pushd apps\\x; popd; npm run deploy', 'Set-Location apps\\x; Set-Location $X; npm run deploy'],
    cmd: ['pushd apps\\x & popd & npm run deploy', 'pushd apps\\x && npm ci && popd && npm run deploy', 'cd apps\\x & cd %X% & npm run deploy'],
  };
  for (const [shell, commands] of Object.entries(denied)) {
    for (const command of commands) {
      assert.match(commandViolation(command, { ...options, shell }) ?? '', /package\.json のスクリプト「deploy」の中身で判定しました。本番/, `${shell}: ${command}`);
      assert.deepEqual(deploymentIntents(command, { ...options, shell }), { direct: [], wrapped: true }, `${shell}: ${command}`);
      assert.equal(scriptsMentionDatabricks(command, { ...options, shell }), true, `${shell}: ${command}`);
    }
  }
  // popd の後に npm が無い形（apps/x の無害な deploy だけが走る）は止めすぎない。
  for (const [shell, command] of [['bash', 'pushd apps/x && npm run deploy && popd'], ['powershell', 'Push-Location apps\\x; npm run deploy; Pop-Location'], ['cmd', 'pushd apps\\x && npm run deploy && popd']]) {
    assert.equal(commandViolation(command, { ...options, shell }), null, `${shell}: ${command}`);
    assert.deepEqual(deploymentIntents(command, { ...options, shell }), { direct: [], wrapped: false }, `${shell}: ${command}`);
    assert.equal(scriptsMentionDatabricks(command, { ...options, shell }), false, `${shell}: ${command}`);
  }
});

// パイプラインの段・バックグラウンドの段の cd は、呼び出し元のシェルの場所を変えない（bash のパイプはサブシェル、& はバックグラウンド、
// cmd のパイプの両側は別の cmd.exe、PowerShell 7 の & はバックグラウンドジョブ）。後ろの npm run deploy は元の場所（最上位の本番配備）でも判定する。
test('パイプ・バックグラウンドの段の cd の後ろの npm run deploy は、元の場所でも判定して止める（bash・PowerShell・cmd）', async (t) => {
  const { root, readScripts, isDirectory } = await traversalProject(t);
  const options = { cwd: root, readScripts, isDirectory };
  const denied = {
    bash: ['cd apps/x | npm run deploy', 'cd apps/x |& npm run deploy', 'cd apps/x & npm run deploy', 'cd apps/x | cat; npm run deploy', 'cd apps/x & echo; npm run deploy',
      'cd apps/x &\nnpm run deploy', 'true | cd apps/x; npm run deploy', 'pushd apps/x | cat; npm run deploy', '{ cd apps/x; } | cat; npm run deploy', 'coproc { cd apps/x; }; npm run deploy',
      'cd apps/x 2>&1 | cat; npm run deploy', 'cd apps/x |\nnpm run deploy', 'cd apps/x |& cat; npm run deploy', '{ cd apps/x; npm ci; } & npm run deploy'],
    powershell: ['cd apps\\x & npm run deploy', 'cd apps\\x &\nnpm run deploy', 'cd apps\\x | npm run deploy', 'cd apps\\x | Out-Null; npm run deploy', 'Set-Location apps\\x | Out-Null; npm run deploy'],
    cmd: ['cd apps\\x | npm run deploy', 'cd apps\\x | more & npm run deploy', 'cd /d apps\\x | more && npm run deploy'],
  };
  for (const [shell, commands] of Object.entries(denied)) {
    for (const command of commands) {
      assert.match(commandViolation(command, { ...options, shell }) ?? '', /package\.json のスクリプト「deploy」の中身で判定しました。本番/, `${shell}: ${command}`);
      assert.deepEqual(deploymentIntents(command, { ...options, shell }), { direct: [], wrapped: true }, `${shell}: ${command}`);
      assert.equal(scriptsMentionDatabricks(command, { ...options, shell }), true, `${shell}: ${command}`);
    }
  }
  // 逆向き（最上位は無害、apps/x が本番配備）: PowerShell のパイプの段の Set-Location が後ろに効く場合も考え、行き先でも判定する（和）。
  const reversed = await scriptsProject(t, { 'package.json': { scripts: { deploy: 'echo harmless' } }, 'apps/x/package.json': { scripts: { deploy: 'databricks bundle deploy -t prod' } } });
  for (const [shell, command] of [['powershell', 'cd apps\\x | Out-Null; npm run deploy'], ['bash', 'true | cd apps/x; npm run deploy']]) {
    assert.match(commandViolation(command, { cwd: reversed.root, readScripts: reversed.readScripts, isDirectory, shell }) ?? '', /package\.json のスクリプト「deploy」/, `逆向き ${shell}: ${command}`);
  }
});

test('|& の後ろの段にもパイプの前のコマンドを渡す（シェルへ渡す配備と psql へ渡す SQL を止める）', () => {
  for (const [piped, both] of [['echo "databricks bundle deploy -t prod" | bash', 'echo "databricks bundle deploy -t prod" |& bash'], ['echo "DROP TABLE x" | psql', 'echo "DROP TABLE x" |& psql']]) {
    const expected = judge(piped, { shell: 'bash' });
    assert.ok(expected, `| の形は止まる: ${piped}`);
    assert.equal(judge(both, { shell: 'bash' }), expected, `|& の形も同じ理由で止まる: ${both}`);
  }
  assert.equal(deploymentIntents('echo "databricks bundle deploy -t prod" |& bash', { shell: 'bash' }).wrapped, true);
});

test('移動が後ろに効く区切りの cd と、同じ段の中の cd の後ろの npm run deploy は止めすぎない', async (t) => {
  const { root, readScripts, isDirectory } = await traversalProject(t);
  const options = { cwd: root, readScripts, isDirectory };
  const allowed = [['bash', 'cd apps/x && npm run deploy'], ['bash', 'cd apps/x; npm run deploy'], ['bash', 'cd apps/x || true; npm run deploy'], ['bash', 'cd apps/x\nnpm run deploy'],
    ['bash', '{ cd apps/x; }; npm run deploy'], ['bash', 'cd apps/x && npm run deploy | tee log'], ['bash', '(cd apps/x && npm run deploy) | tee log'], ['bash', '{ cd apps/x; npm run deploy; } | cat'],
    ['bash', '(cd apps/x && npm run deploy) &'], ['cmd', 'cd apps\\x & npm run deploy'], ['cmd', 'cd apps\\x & npm run deploy | more'], ['powershell', 'cd apps\\x; npm run deploy | Out-Null']];
  for (const [shell, command] of allowed) {
    assert.equal(commandViolation(command, { ...options, shell }), null, `${shell}: ${command}`);
    assert.deepEqual(deploymentIntents(command, { ...options, shell }), { direct: [], wrapped: false }, `${shell}: ${command}`);
    assert.equal(scriptsMentionDatabricks(command, { ...options, shell }), false, `${shell}: ${command}`);
  }
  // 配備の照合（直接書いた 1 行の配備）は変えない: パイプ・バックグラウンドの段の databricks bundle deploy も、今までどおり scope で直接か包んだかを決める。
  assert.deepEqual(deploymentIntents('databricks bundle deploy -t dev --profile DEV | tee log', { shell: 'bash' }).direct.map(item => item.target), ['dev']);
});

test('速さ: 存在しない場所への cd で候補が多くても、同じ package.json へさかのぼる展開はやり直さず 2 秒未満で終わり、判定は弱まらない', async (t) => {
  const { root, readScripts } = await scriptsProject(t, { 'package.json': { scripts: {
    deploy: 'databricks bundle deploy -t prod', a: 'npm run b', b: 'npm run c', c: 'echo c', devdeploy: 'databricks bundle deploy -t dev --profile DEV',
    // 決め事の無い案件でもプロファイルの明示が要る（中身にプロファイルの無い dev の配備は止まる）。
    devnoprofile: 'databricks bundle deploy -t dev' } } });
  const options = { cwd: root, readScripts, isDirectory: isDirectoryOnDisk };
  // 存在しない場所への cd を 5 回（候補 32）置き、3 段に入れ子の npm run a を 1500 回並べる（約 16KB）。
  const runs = Array.from({ length: 1500 }, () => 'npm run a');
  const input = [...Array.from({ length: 5 }, (_, index) => `cd nope${index}`), ...runs].join('; ');
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const [name, call] of [['commandViolation', () => commandViolation(input, { ...options, shell })], ['deploymentIntents', () => deploymentIntents(input, { ...options, shell })],
      ['scriptsMentionDatabricks', () => scriptsMentionDatabricks(input, { ...options, shell })]]) {
      const started = performance.now();
      const result = call();
      const elapsed = performance.now() - started;
      t.diagnostic(`${shell} ${name}: ${Math.round(elapsed)}ms`);
      assert.ok(elapsed < 2000, `${shell} ${name}: ${elapsed}ms`);
      assert.deepEqual(result, name === 'commandViolation' ? null : name === 'deploymentIntents' ? { direct: [], wrapped: false } : false, `${shell} ${name}`);
    }
  }
  // 記憶しても判定は弱まらない: 同じ形の後ろの本番配備、同じスクリプトでも前置きの環境変数が違う呼び出しは止める。
  const tail = `${input}; npm run deploy`;
  assert.match(commandViolation(tail, options) ?? '', /package\.json のスクリプト「deploy」の中身で判定しました。本番/);
  assert.deepEqual(deploymentIntents(tail, options), { direct: [], wrapped: true });
  assert.equal(scriptsMentionDatabricks(tail, options), true);
  assert.equal(commandViolation('npm run devdeploy; npm run devdeploy', options), null);
  assert.match(commandViolation('npm run devdeploy; DATABRICKS_CONFIG_PROFILE=PROD npm run devdeploy', options) ?? '', /package\.json のスクリプト「devdeploy」/);
  assert.match(commandViolation('npm run devnoprofile', options) ?? '', /package\.json のスクリプト「devnoprofile」の中身で判定しました。基盤の決め事（platform\.config\.json）が無い案件でも/);
  assert.equal(commandViolation('DATABRICKS_CONFIG_PROFILE=DEV npm run devnoprofile', options), null);
});

// package.json のスクリプトの中の行き先の分からない cd（cd -・$OLDPWD・$INIT_CWD・%INIT_CWD%・$env:INIT_CWD・$X・~・引数なし）は、
// npm を呼んだ場所（INIT_CWD）やその前の場所（OLDPWD）へ戻りうる。最上位の deploy は本番配備、apps/x の deploy は無害。
const outerCdScripts = {
  dash: 'cd -; npm run deploy', oldq: 'cd "$OLDPWD" && npm run deploy', oldb: 'cd $OLDPWD; npm run deploy', initq: 'cd "$INIT_CWD" && npm run deploy',
  initb: 'cd ${INIT_CWD} && npm run deploy', pushinit: 'pushd "$INIT_CWD" && npm run deploy', cmdinit: 'cd %INIT_CWD% && npm run deploy',
  cmdinitd: 'cd /d %INIT_CWD% && npm run deploy', cmdpush: 'pushd %INIT_CWD% && npm run deploy', pwsh: 'pwsh -Command "Set-Location $env:INIT_CWD; npm run deploy"',
  varx: 'cd "$X" && npm run deploy', home: 'cd && npm run deploy', tilde: 'cd ~ && npm run deploy',
  // 入れ子の npm でも外側の場所を引き継ぐ。
  nested: 'npm run go2', go2: 'cd "$INIT_CWD" && npm run deploy',
};
// apps/x のスクリプトを呼ぶ 4 通り（bash の --prefix・cd の後、PowerShell・cmd の cd の後）。
const outerCalls = name => [['bash', `npm --prefix apps/x run ${name}`], ['bash', `cd apps/x && npm run ${name}`], ['powershell', `cd apps/x; npm run ${name}`], ['cmd', `cd apps/x && npm run ${name}`]];

test('スクリプトの中の行き先の分からない cd で呼び出し元の場所へ戻る本番配備を、4 通りの呼び出しすべてで止める', async (t) => {
  const { root, readScripts } = await scriptsProject(t, { 'package.json': { scripts: { deploy: 'databricks bundle deploy -t prod' } },
    'apps/x/package.json': { scripts: { deploy: 'echo harmless', ...outerCdScripts } } });
  const options = { cwd: root, readScripts, isDirectory: isDirectoryOnDisk };
  for (const name of Object.keys(outerCdScripts)) {
    for (const [shell, command] of outerCalls(name)) {
      assert.match(commandViolation(command, { ...options, shell }) ?? '', new RegExp(`package\\.json のスクリプト「${name}」の中身で判定しました。本番`), `${shell}: ${command}`);
      assert.deepEqual(deploymentIntents(command, { ...options, shell }), { direct: [], wrapped: true }, `${shell}: ${command}`);
      assert.equal(scriptsMentionDatabricks(command, { ...options, shell }), true, `${shell}: ${command}`);
    }
  }
  // 展開の記憶は外側の場所ごと: 同じ apps/x の go を、先に apps/x から（無害）、後に最上位から呼ぶ形も止める（1 回目の結果を使い回さない）。
  const twice = 'npm run initq; cd ../..; npm --prefix apps/x run initq';
  const fromX = { ...options, cwd: join(root, 'apps', 'x') };
  assert.match(commandViolation(twice, fromX) ?? '', /package\.json のスクリプト「initq」の中身で判定しました。本番/, twice);
  assert.deepEqual(deploymentIntents(twice, fromX), { direct: [], wrapped: true }, twice);
  assert.equal(scriptsMentionDatabricks(twice, fromX), true, twice);
});

test('呼び出し元が同じ場所・最上位が無害・存在する場所への cd の形は止めすぎない', async (t) => {
  const { root, readScripts } = await scriptsProject(t, { 'package.json': { scripts: { deploy: 'databricks bundle deploy -t prod', build: 'databricks bundle deploy -t prod' } },
    'apps/x/package.json': { scripts: { deploy: 'echo harmless', go: 'cd "$INIT_CWD" && npm run deploy', dash: 'cd -; npm run deploy', sub: 'cd sub && npm run build',
      // npm が起動するシェルのスタックは空で、popd は失敗して元の場所に留まる（外側の場所を加えない）。
      pop: 'popd; npm run deploy' } },
    'apps/x/sub/package.json': { scripts: { build: 'echo build' } } });
  const options = { cwd: root, readScripts, isDirectory: isDirectoryOnDisk };
  const allowed = (command, extra, label) => {
    assert.equal(commandViolation(command, { ...options, ...extra }), null, label);
    assert.deepEqual(deploymentIntents(command, { ...options, ...extra }), { direct: [], wrapped: false }, label);
    assert.equal(scriptsMentionDatabricks(command, { ...options, ...extra }), false, label);
  };
  // 作業フォルダーが apps/x なら、INIT_CWD・OLDPWD も apps/x の中で、無害な deploy だけが走る。
  for (const name of ['go', 'dash']) allowed(`npm run ${name}`, { cwd: join(root, 'apps', 'x') }, `cwd=apps/x: npm run ${name}`);
  // スクリプトの中で存在する場所への cd は、今までどおり行き先だけで判定する（最上位の build は本番配備だが走らない）。
  for (const name of ['sub', 'pop']) for (const [shell, command] of outerCalls(name)) allowed(command, { shell }, `${shell}: ${command}`);
  // 最上位の deploy が無害な案件では、apps/x のスクリプトの cd - は通る。
  const harmless = await scriptsProject(t, { 'package.json': { scripts: { deploy: 'echo top' } }, 'apps/x/package.json': { scripts: { deploy: 'echo harmless', dash: 'cd -; npm run deploy' } } });
  for (const [shell, command] of outerCalls('dash')) {
    const extra = { shell, cwd: harmless.root, readScripts: harmless.readScripts };
    allowed(command, extra, `最上位が無害 ${shell}: ${command}`);
  }
});

test('速さ: 存在しない場所への cd の後にスクリプトの中の cd - を 1500 回展開しても 2 秒未満で終わり、判定は変わらない', async (t) => {
  const { root, readScripts } = await scriptsProject(t, { 'package.json': { scripts: { deploy: 'databricks bundle deploy -t prod', a: 'cd -; npm run b', b: 'npm run c', c: 'echo c' } } });
  const options = { cwd: root, readScripts, isDirectory: isDirectoryOnDisk };
  // 存在しない場所への cd を 5 回（候補 32）置き、中で cd - をする npm run a を 1500 回並べる。外側の場所の候補も 32 になる。
  const input = [...Array.from({ length: 5 }, (_, index) => `cd nope${index}`), ...Array.from({ length: 1500 }, () => 'npm run a')].join('; ');
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const [name, call] of [['commandViolation', () => commandViolation(input, { ...options, shell })], ['deploymentIntents', () => deploymentIntents(input, { ...options, shell })],
      ['scriptsMentionDatabricks', () => scriptsMentionDatabricks(input, { ...options, shell })]]) {
      const started = performance.now();
      const result = call();
      const elapsed = performance.now() - started;
      t.diagnostic(`${shell} ${name}: ${Math.round(elapsed)}ms`);
      assert.ok(elapsed < 2000, `${shell} ${name}: ${elapsed}ms`);
      assert.deepEqual(result, name === 'commandViolation' ? null : name === 'deploymentIntents' ? { direct: [], wrapped: false } : false, `${shell} ${name}`);
    }
  }
  // 後ろの本番配備は止める。
  const tail = `${input}; npm run deploy`;
  assert.match(commandViolation(tail, options) ?? '', /package\.json のスクリプト「deploy」の中身で判定しました。本番/);
  assert.deepEqual(deploymentIntents(tail, options), { direct: [], wrapped: true });
  assert.equal(scriptsMentionDatabricks(tail, options), true);
});

// 1 つの package.json の a・b・c（a は cd a0..a9 の間に npm run b、b は同じく npm run c、c は echo を 1800 行）を、
// 最上位から cd t0..t9 の間に npm run a で呼ぶ。外側の場所が呼ぶ位置ごとに違っても、中身が外側の場所を使わない展開は記憶を使い回す。
// dash: c の先頭に cd -（一番内側の展開が外側の場所を使う）。
async function expansionProject(t, { dash = false } = {}) {
  const dirsOf = prefix => Array.from({ length: 10 }, (_, index) => `${prefix}${index}`);
  const chain = (prefix, next) => [`npm run ${next}`, ...dirsOf(prefix).flatMap(dir => [`cd ${dir}`, `npm run ${next}`])].join('; ');
  const lines = Array.from({ length: 1800 }, (_, index) => `echo ${index}`).join('; ');
  const project = await scriptsProject(t, { 'package.json': { scripts: { a: chain('a', 'b'), b: chain('b', 'c'), c: dash ? `cd -; ${lines}` : lines, deploy: 'databricks bundle deploy -t prod' } } });
  for (const prefix of ['t', 'a', 'b']) await mkdir(join(project.root, ...dirsOf(prefix)), { recursive: true });
  return { ...project, isDirectory: isDirectoryOnDisk, top: chain('t', 'a') };
}
function timedJudgements(t, input, options) {
  const results = {};
  for (const [name, call] of [['commandViolation', () => commandViolation(input, options)], ['deploymentIntents', () => deploymentIntents(input, options)],
    ['scriptsMentionDatabricks', () => scriptsMentionDatabricks(input, options)]]) {
    const started = performance.now();
    results[name] = call();
    const elapsed = performance.now() - started;
    t.diagnostic(`${options.shell ?? 'bash'} ${name} ${input.slice(-20)}: ${Math.round(elapsed)}ms`);
    assert.ok(elapsed < 2000, `${options.shell ?? 'bash'} ${name}: ${Math.round(elapsed)}ms`);
  }
  return results;
}

test('速さ: 1 つの package.json の 3 段の展開を外側の場所の違う 11×11×11 の位置から呼んでも 2 秒未満で終わり、結果は変わらない', async (t) => {
  const { root, readScripts, isDirectory, top } = await expansionProject(t);
  for (const shell of ['bash', 'powershell', 'cmd']) {
    const options = { cwd: root, readScripts, isDirectory, shell };
    assert.deepEqual(timedJudgements(t, top, options), { commandViolation: null, deploymentIntents: { direct: [], wrapped: false }, scriptsMentionDatabricks: false }, shell);
  }
  // 後ろの本番配備は止める。
  const tail = timedJudgements(t, `${top}; npm run deploy`, { cwd: root, readScripts, isDirectory, shell: 'bash' });
  assert.match(tail.commandViolation ?? '', /package\.json のスクリプト「deploy」の中身で判定しました。本番/);
  assert.deepEqual(tail.deploymentIntents, { direct: [], wrapped: true });
  assert.equal(tail.scriptsMentionDatabricks, true);
});

test('一番内側のスクリプトが外側の場所を使う形（先頭に cd -）でも 2 秒未満で終わり、展開の上限を超えたら通さない', async (t) => {
  const { root, readScripts, isDirectory, top } = await expansionProject(t, { dash: true });
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const input of [top, `${top}; npm run deploy`]) {
      const result = timedJudgements(t, input, { cwd: root, readScripts, isDirectory, shell });
      // 本番配備で止まるか、展開の上限の理由で止まる（allow にしない）。配備の照合と決め事を読む手がかりも止める側に倒す。
      assert.match(result.commandViolation ?? '', /package\.json のスクリプト「(?:a|deploy)」の中身で判定しました。(?:本番|スクリプトの展開が多すぎる)/, `${shell}: ${input.slice(-30)}`);
      assert.deepEqual(result.deploymentIntents, { direct: [], wrapped: true }, `${shell}: ${input.slice(-30)}`);
      assert.equal(result.scriptsMentionDatabricks, true, `${shell}: ${input.slice(-30)}`);
    }
  }
  // 配備の無い形は展開の上限で止まる（中身を確かめ切れないものは通さない）。
  assert.match(commandViolation(top, { cwd: root, readScripts, isDirectory }) ?? '', /スクリプトの展開が多すぎる/);
});

// スクリプトの中の場所の旗（--prefix・--cwd・-C）の値が行き先の分からない形（$INIT_CWD・$OLDPWD・%INIT_CWD%）は、
// 呼び出し元の場所（外側の場所）へ戻りうるので、その場所でも判定する。最上位の deploy は本番配備、apps/x の deploy は無害。
const outerFlagScripts = {
  prefixvar: 'npm --prefix "$INIT_CWD" run deploy', prefixvar2: 'npm --prefix $OLDPWD run deploy', yarncwd: 'yarn --cwd "$INIT_CWD" deploy',
  wsroot: 'npm -w . --prefix=$INIT_CWD run deploy', prefixeq: 'npm --prefix=$INIT_CWD run deploy', cmdprefix: 'npm --prefix %INIT_CWD% run deploy',
  after: 'npm run deploy --prefix "$INIT_CWD"', pnpmdir: 'pnpm -C "$INIT_CWD" run deploy', home: 'npm --prefix ~ run deploy',
};

test('スクリプトの中の場所の旗の値が変数で呼び出し元へ戻る本番配備を、4 通りの呼び出しすべてで止める', async (t) => {
  const { root, readScripts } = await scriptsProject(t, { 'package.json': { scripts: { deploy: 'databricks bundle deploy -t prod' } },
    'apps/x/package.json': { scripts: { deploy: 'echo harmless', ...outerFlagScripts } } });
  const options = { cwd: root, readScripts, isDirectory: isDirectoryOnDisk };
  for (const name of Object.keys(outerFlagScripts)) {
    for (const [shell, command] of outerCalls(name)) {
      assert.match(commandViolation(command, { ...options, shell }) ?? '', new RegExp(`package\\.json のスクリプト「${name}」の中身で判定しました。本番`), `${shell}: ${command}`);
      assert.deepEqual(deploymentIntents(command, { ...options, shell }), { direct: [], wrapped: true }, `${shell}: ${command}`);
      assert.equal(scriptsMentionDatabricks(command, { ...options, shell }), true, `${shell}: ${command}`);
    }
  }
});

test('呼び出し元が apps/x・最上位が無害の形は、場所の旗の値が変数でも止めすぎない', async (t) => {
  const { root, readScripts } = await scriptsProject(t, { 'package.json': { scripts: { deploy: 'databricks bundle deploy -t prod' } },
    'apps/x/package.json': { scripts: { deploy: 'echo harmless', ...outerFlagScripts } } });
  const allowed = (command, options, label) => {
    assert.equal(commandViolation(command, options), null, label);
    assert.deepEqual(deploymentIntents(command, options), { direct: [], wrapped: false }, label);
    assert.equal(scriptsMentionDatabricks(command, options), false, label);
  };
  // 作業フォルダーが apps/x なら、INIT_CWD・OLDPWD も apps/x で、無害な deploy だけが走る。
  for (const name of Object.keys(outerFlagScripts)) {
    for (const shell of ['bash', 'powershell', 'cmd']) allowed(`npm run ${name}`, { cwd: join(root, 'apps', 'x'), readScripts, isDirectory: isDirectoryOnDisk, shell }, `cwd=apps/x ${shell}: npm run ${name}`);
  }
  // 最上位の deploy が無害な案件では、最上位から呼んでも通る。
  const harmless = await scriptsProject(t, { 'package.json': { scripts: { deploy: 'echo top' } }, 'apps/x/package.json': { scripts: { deploy: 'echo harmless', ...outerFlagScripts } } });
  for (const name of Object.keys(outerFlagScripts)) {
    for (const [shell, command] of outerCalls(name)) allowed(command, { cwd: harmless.root, readScripts: harmless.readScripts, isDirectory: isDirectoryOnDisk, shell }, `最上位が無害 ${shell}: ${command}`);
  }
});

// スクリプトの中の行き先の分からない cd（cd $(git rev-parse --show-toplevel)・cd "$PROJECT_ROOT"・cd "$npm_config_local_prefix"/../..）は、
// 呼び出す場所の外（案件の根や途中の祖先）へも移りうるので、root を渡した時は、呼び出す場所から案件の根までの祖先でも判定する。
// 最上位の deploy は本番配備、apps/x の deploy は無害。作業フォルダーは apps/x。
const rootCdScripts = {
  gitroot: 'cd $(git rev-parse --show-toplevel) && npm run deploy', rootvar: 'cd "$PROJECT_ROOT" && npm run deploy',
  npmroot: 'cd "$npm_config_local_prefix"/../.. && npm run deploy', cmdroot: 'cd /d %PROJECT_ROOT% && npm run deploy',
  prefixroot: 'npm --prefix "$PROJECT_ROOT" run deploy', nested: 'npm run rootvar',
};
const rootCdPackages = top => ({ 'package.json': { scripts: { deploy: top } }, 'apps/x/package.json': { scripts: { deploy: 'echo harmless', go: 'cd "$INIT_CWD" && npm run deploy', husky: 'cd "$INIT_CWD" && husky install', ...rootCdScripts } } });

test('作業フォルダーが apps/x でも、スクリプトの中の行き先の分からない cd の後の案件の根の本番配備を止める（root を渡した時）', async (t) => {
  const { root, readScripts } = await scriptsProject(t, rootCdPackages('databricks bundle deploy -t prod'));
  for (const name of Object.keys(rootCdScripts)) {
    for (const shell of ['bash', 'powershell', 'cmd']) {
      const options = { root, cwd: join(root, 'apps', 'x'), readScripts, isDirectory: isDirectoryOnDisk, shell }, command = `npm run ${name}`;
      assert.match(commandViolation(command, options) ?? '', new RegExp(`package\\.json のスクリプト「${name}」の中身で判定しました。本番`), `${shell}: ${command}`);
      assert.deepEqual(deploymentIntents(command, options), { direct: [], wrapped: true }, `${shell}: ${command}`);
      assert.equal(scriptsMentionDatabricks(command, options), true, `${shell}: ${command}`);
    }
  }
  // 作業フォルダーが package.json の無い apps/x/src でも、さかのぼった apps/x のスクリプトから根まで判定する。
  await mkdir(join(root, 'apps', 'x', 'src'), { recursive: true });
  assert.match(commandViolation('npm run gitroot', { root, cwd: join(root, 'apps', 'x', 'src'), readScripts, isDirectory: isDirectoryOnDisk }) ?? '', /スクリプト「gitroot」の中身で判定しました。本番/);
});

test('最上位が無害な案件・root を渡さない呼び出し・$INIT_CWD へ戻る形は止めすぎない', async (t) => {
  const allowed = (command, options, label) => {
    assert.equal(commandViolation(command, options), null, label);
    assert.deepEqual(deploymentIntents(command, options), { direct: [], wrapped: false }, label);
    assert.equal(scriptsMentionDatabricks(command, options), false, label);
  };
  // 最上位の deploy が無害な案件では、root を渡しても通る。
  const harmless = await scriptsProject(t, rootCdPackages('echo top'));
  for (const name of Object.keys(rootCdScripts)) {
    allowed(`npm run ${name}`, { root: harmless.root, cwd: join(harmless.root, 'apps', 'x'), readScripts: harmless.readScripts, isDirectory: isDirectoryOnDisk }, `最上位が無害: ${name}`);
  }
  // root を渡さない呼び出しは今までどおり（呼び出す場所と通った場所だけ）。
  const { root, readScripts } = await scriptsProject(t, rootCdPackages('databricks bundle deploy -t prod'));
  for (const name of Object.keys(rootCdScripts)) allowed(`npm run ${name}`, { cwd: join(root, 'apps', 'x'), readScripts, isDirectory: isDirectoryOnDisk }, `root なし: ${name}`);
  // npm は $INIT_CWD を npm を呼んだ場所に必ず置き直すので、$INIT_CWD へ戻る形は root を渡しても呼び出す場所だけで判定する（husky install など）。
  for (const name of ['go', 'husky']) {
    for (const shell of ['bash', 'powershell', 'cmd']) allowed(`npm run ${name}`, { root, cwd: join(root, 'apps', 'x'), readScripts, isDirectory: isDirectoryOnDisk, shell }, `$INIT_CWD ${shell}: ${name}`);
  }
  // ただし、スクリプトの中で INIT_CWD を置き換える形は、行き先の分からない cd として根まで判定する。
  const reassigned = await scriptsProject(t, { 'package.json': { scripts: { deploy: 'databricks bundle deploy -t prod' } },
    'apps/x/package.json': { scripts: { deploy: 'echo harmless', set: 'export INIT_CWD=$(git rev-parse --show-toplevel); cd "$INIT_CWD" && npm run deploy',
      cmdset: 'set INIT_CWD=..\\.. && cd /d %INIT_CWD% && npm run deploy' } } });
  for (const name of ['set', 'cmdset']) {
    assert.match(commandViolation(`npm run ${name}`, { root: reassigned.root, cwd: join(reassigned.root, 'apps', 'x'), readScripts: reassigned.readScripts, isDirectory: isDirectoryOnDisk }) ?? '',
      new RegExp(`スクリプト「${name}」の中身で判定しました。本番`), name);
  }
  // $INIT_CWD を信頼するのは npm で動くスクリプトだけ。yarn・pnpm・bun は環境の INIT_CWD を受け継ぎうるので、呼ぶ前に置き換えられると根へ移りうる。
  for (const command of ['INIT_CWD=../.. yarn go', 'export INIT_CWD=$(git rev-parse --show-toplevel); yarn go', 'INIT_CWD=../.. pnpm run go', 'INIT_CWD=../.. bun run go']) {
    assert.match(commandViolation(command, { root, cwd: join(root, 'apps', 'x'), readScripts, isDirectory: isDirectoryOnDisk }) ?? '', /本番|場所の候補/, command);
    assert.equal(deploymentIntents(command, { root, cwd: join(root, 'apps', 'x'), readScripts, isDirectory: isDirectoryOnDisk }).wrapped, true, command);
    assert.equal(scriptsMentionDatabricks(command, { root, cwd: join(root, 'apps', 'x'), readScripts, isDirectory: isDirectoryOnDisk }), true, command);
  }
  // 祖先は案件の根（root）までで、根より上（案件の外）の package.json は判定しない（ここでは apps/x を根として渡す）。
  assert.equal(commandViolation('npm run rootvar', { root: join(root, 'apps', 'x'), cwd: join(root, 'apps', 'x'), readScripts, isDirectory: isDirectoryOnDisk }), null);
});

// workspace の旗（npm -w・--workspace・--workspaces・-ws、pnpm --filter・-F・-r・recursive、yarn workspace・workspaces foreach、bun --filter）は、
// 最上位の package.json ではなく、その workspace の package.json で展開して判定する。名前は workspaces の宣言（package.json の workspaces・pnpm-workspace.yaml）から場所を引く。
// 読み手は案件の中だけを読み、package.json の name と workspaces も返す（hook の packageScriptsReader と同じ形）。
async function workspaceProject(t, packages) {
  const { root } = await scriptsProject(t, packages);
  const inside = directory => directory === root || directory.startsWith(root + sep);
  const readScripts = directory => {
    const path = join(directory, 'package.json');
    if (!inside(directory) || !existsSync(path)) return { status: 'absent' };
    try { const value = JSON.parse(readFileSync(path, 'utf8')); return { status: 'ok', scripts: value.scripts ?? {}, name: value.name, workspaces: value.workspaces }; } catch { return { status: 'invalid' }; }
  };
  const readPnpmWorkspace = directory => {
    const path = join(directory, 'pnpm-workspace.yaml');
    if (!inside(directory) || !existsSync(path)) return { status: 'absent' };
    const found = pnpmWorkspacePackages(readFileSync(path, 'utf8'));
    return found ? { status: 'ok', packages: found } : { status: 'invalid' };
  };
  const listDirectories = directory => { try { return readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); } catch { return []; } };
  return { root, options: { cwd: root, readScripts, readPnpmWorkspace, listDirectories, isDirectory: isDirectoryOnDisk } };
}
const PROD_DEPLOY = 'databricks bundle deploy -t prod';
const workspacePackages = ({ top = 'echo top', x = PROD_DEPLOY, y = 'echo y', workspaces = ['apps/*'], pnpm = "packages:\n  - 'apps/*'\n" } = {}) => ({
  'package.json': { name: 'root', workspaces, scripts: { deploy: top, 'deploy:all': 'npm run deploy --workspaces', build: 'echo build', lint: 'echo lint', test: 'echo test' } },
  ...(pnpm === null ? {} : { 'pnpm-workspace.yaml': pnpm }),
  'apps/x/package.json': { name: 'x', scripts: { deploy: x, build: 'tsc -p .', lint: 'eslint .', test: 'node --test' } },
  'apps/y/package.json': { name: '@scope/y', scripts: { deploy: y, build: 'tsc -p .', lint: 'eslint .', test: 'node --test' } },
});
// 場所・名前で apps/x だけを選ぶ形。
const WORKSPACE_X = ['npm -w apps/x run deploy', 'npm --workspace=apps/x run deploy', 'npm --workspace apps/x run deploy', 'npm -w ./apps/x run deploy', 'npm -w x run deploy',
  'npm run deploy -w apps/x', 'npm run deploy --workspace=x', 'pnpm --filter ./apps/x run deploy', 'pnpm -F ./apps/x run deploy', 'pnpm --filter=./apps/x run deploy', 'pnpm --filter x run deploy',
  'pnpm --filter "{apps/x}" run deploy', 'yarn workspace x deploy', 'yarn workspace x run deploy', 'bun --filter ./apps/x run deploy', 'bun run --filter ./apps/x deploy', 'bun --filter x run deploy'];
const WORKSPACE_REASON = /package\.json のスクリプト「[^」]+」の中身で判定しました。workspace の旗/;
function assertWorkspaceStopped(command, options, label = `${options.shell ?? 'bash'}: ${command}`) {
  assert.match(commandViolation(command, options) ?? '', WORKSPACE_REASON, label);
  assert.deepEqual(deploymentIntents(command, options), { direct: [], wrapped: true }, label);
  assert.equal(scriptsMentionDatabricks(command, options), true, label);
}

test('最上位から workspace の旗（場所・名前）で apps/x の本番の deploy を呼ぶ形を、3 つの判定・3 つのシェルで止める', async (t) => {
  const { root, options } = await workspaceProject(t, workspacePackages());
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of WORKSPACE_X) assertDeployDenied(command, { ...options, shell });
  }
  // 作業フォルダーが別の workspace（apps/y）でも、祖先の宣言から名前を引く。
  for (const command of ['yarn workspace x deploy', 'pnpm --filter x run deploy', 'npm -w x run deploy']) assertDeployDenied(command, { ...options, cwd: join(root, 'apps', 'y'), shell: 'bash' });
  // package.json の workspaces が { packages: [...] } の形で、pnpm-workspace.yaml が無い案件でも引く（pnpm は pnpm-workspace.yaml だけを読むが、和で判定する）。
  const object = await workspaceProject(t, workspacePackages({ workspaces: { packages: ['apps/x', 'apps/y'] }, pnpm: null }));
  for (const command of ['yarn workspace x deploy', 'npm -w x run deploy', 'bun --filter x run deploy']) assertDeployDenied(command, { ...object.options, shell: 'bash' });
});

test('名前から場所を引けない形と、全部の workspace を回す形は、どれかの workspace の deploy が本番なら止める', async (t) => {
  const { options } = await workspaceProject(t, workspacePackages());
  const every = ['npm run deploy --workspaces', 'npm --workspaces run deploy', 'npm -ws run deploy', 'npm run deploy -ws', 'npm --workspaces=true run deploy', 'npm -w "apps/*" run deploy', 'npm -w apps run deploy',
    'pnpm -r run deploy', 'pnpm --recursive run deploy', 'pnpm recursive run deploy', 'pnpm m run deploy', 'pnpm --filter "x..." run deploy', 'pnpm --filter "./apps/*" run deploy', 'pnpm --filter "!@scope/y" run deploy',
    'yarn workspaces foreach -A run deploy', 'yarn workspaces foreach --all -j 4 run deploy', 'yarn workspaces foreach -A deploy', 'yarn workspaces run deploy', 'bun --filter "*" run deploy', 'bun --filter "./apps/*" run deploy'];
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of every) assertDeployDenied(command, { ...options, shell });
  }
  // 最上位のスクリプトの中の全部を回す呼び出しも止める。
  assert.match(commandViolation('npm run deploy:all', options) ?? '', /package\.json のスクリプト「deploy:all」の中身で判定しました。本番/);
  assert.deepEqual(deploymentIntents('npm run deploy:all', options), { direct: [], wrapped: true });
  // 名前から場所を引けない形は、中身が無害でも止める（行き先の分からない場所として）。
  const harmless = await workspaceProject(t, workspacePackages({ x: 'echo x' }));
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of ['yarn workspace nope deploy', 'pnpm --filter nope run deploy', 'npm -w nope run deploy', 'bun --filter nope run deploy', 'npm -w ./apps/none run deploy', 'yarn workspace nope lint']) {
      assertWorkspaceStopped(command, { ...harmless.options, shell });
    }
  }
  assertWorkspaceStopped('yarn workspace "$W" deploy', harmless.options);
  // 宣言を確かめられない（複雑な glob・一覧の読み手が無い・pnpm-workspace.yaml の読み手が無い・宣言が無い・多すぎる）。
  const globstar = await workspaceProject(t, workspacePackages({ x: 'echo x', workspaces: ['apps/**'], pnpm: null }));
  assertWorkspaceStopped('yarn workspace x deploy', globstar.options);
  assertWorkspaceStopped('npm run deploy --workspaces', globstar.options);
  assertWorkspaceStopped('yarn workspace x deploy', { ...harmless.options, listDirectories: null });
  assertWorkspaceStopped('pnpm --filter x run deploy', { ...harmless.options, readPnpmWorkspace: null });
  const single = await workspaceProject(t, { 'package.json': { name: 'one', scripts: { deploy: 'echo one', lint: 'eslint .' } } });
  assertWorkspaceStopped('npm --workspaces run deploy', single.options);
  assertWorkspaceStopped('pnpm -r run deploy', single.options);
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`apps/a${index}/package.json`, { name: `a${index}`, scripts: { lint: 'eslint .' } }]));
  const crowded = await workspaceProject(t, { 'package.json': { name: 'root', workspaces: ['apps/*'], scripts: {} }, ...many });
  assertWorkspaceStopped('npm run lint --workspaces', crowded.options);
});

test('apps/x の deploy が無害なら通し、workspace の旗の無い呼び出しと workspace の lint・test・build は止めない', async (t) => {
  // apps/x は無害、apps/y は本番。apps/x を選ぶ形は apps/y を判定しない。
  const { options } = await workspaceProject(t, workspacePackages({ x: 'echo harmless', y: PROD_DEPLOY }));
  const normal = ['npm run build', 'npm run deploy', 'npm test', 'pnpm run lint', 'yarn build', 'bun run test', 'npm -w apps/x run lint', 'npm -w apps/x test', 'npm run build --workspaces', 'npm test -ws',
    'pnpm -r run build', 'pnpm --filter x run test', 'pnpm -F "./apps/*" run lint', 'pnpm -w run deploy', 'yarn workspace x build', 'yarn workspace @scope/y test', 'yarn workspaces foreach -A run lint',
    'bun --filter "*" run build', 'npm --prefix apps/x run deploy', 'yarn workspace root deploy', 'pnpm --filter root run deploy'];
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of [...WORKSPACE_X, ...normal]) assertDeployAllowed(command, { ...options, shell });
  }
  // 同じ案件で apps/y を選ぶと止める（判定が選んだ workspace の package.json による）。
  for (const command of ['yarn workspace @scope/y deploy', 'npm -w apps/y run deploy', 'pnpm --filter @scope/y run deploy', 'npm run deploy --workspaces']) assertDeployDenied(command, { ...options, shell: 'bash' });
  // workspace の根も名前で選べる（yarn・pnpm）。根の deploy が本番なら止める。
  const rootProd = await workspaceProject(t, workspacePackages({ top: PROD_DEPLOY, x: 'echo x' }));
  for (const command of ['yarn workspace root deploy', 'pnpm --filter root run deploy']) assertDeployDenied(command, { ...rootProd.options, shell: 'bash' });
});

test('pnpm-workspace.yaml の packages を読む（ブロックとフローの並び・引用符・注釈。packages が無い・読めない形は null）', () => {
  assert.deepEqual(pnpmWorkspacePackages("packages:\n  - 'apps/*'\n  - \"libs/core\" # 注釈\n  - tools\n\ncatalog:\n  react: ^18\n"), ['apps/*', 'libs/core', 'tools']);
  assert.deepEqual(pnpmWorkspacePackages("# 先頭の注釈\npackages: ['apps/*', \"libs/*\"]\n"), ['apps/*', 'libs/*']);
  assert.deepEqual(pnpmWorkspacePackages('﻿packages:\r\n  - apps/*\r\n'), ['apps/*']);
  assert.deepEqual(pnpmWorkspacePackages('packages: []\n'), []);
  // 字下げの無いブロックの並び・引用したキー・複数行のフローの並びも読む。
  assert.deepEqual(pnpmWorkspacePackages("packages:\n- 'apps/*'\n- libs/*\ncatalog:\n  react: ^18\n"), ['apps/*', 'libs/*']);
  assert.deepEqual(pnpmWorkspacePackages('"packages":\n  - apps/*\n'), ['apps/*']);
  assert.deepEqual(pnpmWorkspacePackages("'packages': [apps/*]\n"), ['apps/*']);
  assert.deepEqual(pnpmWorkspacePackages('packages: [\n  apps/*,\n  libs/*,\n]\n'), ['apps/*', 'libs/*']);
  assert.deepEqual(pnpmWorkspacePackages('packages:\n    - apps/*\n'), ['apps/*']);
  // packages が無い・値が無い（pnpm の既定が分からない）と、分からない形は null。
  assert.equal(pnpmWorkspacePackages('onlyBuiltDependencies:\n  - esbuild\n'), null);
  assert.equal(pnpmWorkspacePackages('packages:\n'), null);
  assert.equal(pnpmWorkspacePackages('packages:\n  apps: x\n'), null);
  assert.equal(pnpmWorkspacePackages('packages: *anchor\n'), null);
  assert.equal(pnpmWorkspacePackages('packages:\n  - &a apps/*\n'), null);
  assert.equal(pnpmWorkspacePackages('packages: [\n  apps/*\n'), null);
  assert.equal(pnpmWorkspacePackages('packages: |\n  apps/*\n'), null);
});

test('npm の根の旗（-iwr・--iwr・略記）と真偽の旗の書き方（--ws・--ws=true・--workspaces true）を読む', async (t) => {
  // 根の deploy は本番、apps/x・apps/y は無害。npm -w apps/x は根を走らせないが、根の旗があれば根も走る。
  const top = await workspaceProject(t, workspacePackages({ top: PROD_DEPLOY, x: 'echo x' }));
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of ['npm -iwr -w apps/x run deploy', 'npm -w apps/x -iwr run deploy', 'npm --iwr -w apps/x run deploy', 'npm --include-work -w apps/x run deploy',
      'npm --include-w -w apps/x run deploy', 'npm --include-workspace-root=true -w apps/x run deploy', 'npm --include-workspace-root true -w apps/x run deploy', 'npm -w apps/x --iwr run deploy',
      'npm --incl -w apps/x run deploy', 'npm --include- -w apps/x run deploy', 'npm run deploy -w apps/x -iwr']) assertDeployDenied(command, { ...top.options, shell });
    for (const command of ['npm -w apps/x run deploy', 'npm --include-workspace-root=false -w apps/x run deploy', 'npm --include-workspace-root false -w apps/x run deploy',
      'npm --include=dev -w apps/x run deploy']) assertDeployAllowed(command, { ...top.options, shell });
  }
  // apps/x の deploy は本番、根は無害。
  const { options } = await workspaceProject(t, workspacePackages());
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of ['npm --ws run deploy', 'npm run deploy --ws', 'npm --ws=true run deploy', 'npm --workspaces true run deploy', 'npm -ws true run deploy', 'npm run deploy --workspaces true']) {
      assertDeployDenied(command, { ...options, shell });
    }
    for (const command of ['npm --workspaces=false run deploy', 'npm --workspaces false run deploy', 'npm --ws false run build']) assertDeployAllowed(command, { ...options, shell });
  }
});

test('npm -w 名前は、同じ名前のフォルダー（workspace でない）があっても、名前の一致する workspace でも判定する', async (t) => {
  const { options } = await workspaceProject(t, { 'package.json': { name: 'root', workspaces: ['packages/*'], scripts: { deploy: 'echo harmless' } },
    'site/package.json': { name: 'site-tools', scripts: { deploy: 'echo harmless' } }, 'packages/web/package.json': { name: 'site', scripts: { deploy: PROD_DEPLOY } } });
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of ['npm -w site run deploy', 'npm run deploy --workspace=site', 'npm --workspace site run deploy']) assertDeployDenied(command, { ...options, shell });
  }
  // 名前の一致する workspace が無ければ、フォルダーだけで判定する（無害なら通す）。
  assertDeployAllowed('npm -w site run deploy', { ...(await workspaceProject(t, { 'package.json': { name: 'root', workspaces: ['packages/*'], scripts: {} },
    'site/package.json': { name: 'site-tools', scripts: { deploy: 'echo harmless' } }, 'packages/web/package.json': { name: 'web', scripts: { deploy: PROD_DEPLOY } } })).options, shell: 'bash' });
});

test('pnpm-workspace.yaml の字下げの無い並び・引用したキー・複数行の並びを読み、packages の無い時の pnpm の呼び出しは止める', async (t) => {
  const pnpmOnly = pnpm => ({ 'package.json': { name: 'root', scripts: { deploy: 'echo harmless', build: 'echo b' } }, 'pnpm-workspace.yaml': pnpm,
    'apps/x/package.json': { name: 'x', scripts: { deploy: PROD_DEPLOY, build: 'tsc' } }, 'apps/y/package.json': { name: '@acme/y', scripts: { deploy: 'echo harmless', build: 'tsc' } } });
  for (const pnpm of ['packages:\n- apps/*\n', "packages:\n- 'apps/*'\n- libs/*\n", 'packages: [\n  apps/*\n]\n', '"packages":\n  - apps/*\n', 'packages:\n    - apps/*\n']) {
    const { options } = await workspaceProject(t, pnpmOnly(pnpm));
    for (const shell of ['bash', 'powershell', 'cmd']) {
      for (const command of ['pnpm -r run deploy', 'pnpm --filter x run deploy']) assertDeployDenied(command, { ...options, shell }, `${JSON.stringify(pnpm)} ${shell}: ${command}`);
      for (const command of ['pnpm -r run build', 'pnpm --filter @acme/y run build']) assertDeployAllowed(command, { ...options, shell }, `${JSON.stringify(pnpm)} ${shell}: ${command}`);
    }
  }
  // packages が無い（pnpm の既定が分からない）時は、pnpm の全部を回す形・名前の形を止める。場所の形は場所で判定する。
  const settings = await workspaceProject(t, pnpmOnly('onlyBuiltDependencies:\n  - esbuild\n'));
  for (const command of ['pnpm -r run deploy', 'pnpm -r run build', 'pnpm --filter x run deploy']) assertWorkspaceStopped(command, settings.options);
  assertDeployDenied('pnpm --filter ./apps/x run deploy', { ...settings.options, shell: 'bash' });
  // pnpm-workspace.yaml を読まない道具（yarn・npm）は、その読めない形に左右されない。
  const mixed = await workspaceProject(t, workspacePackages({ pnpm: 'onlyBuiltDependencies:\n  - esbuild\n' }));
  assertDeployDenied('yarn workspace x deploy', { ...mixed.options, shell: 'bash' });
  assertDeployAllowed('npm -w apps/y run deploy', { ...mixed.options, shell: 'bash' });
});

test('pnpm の scope を省いた名前（--filter web で @acme/web）を引く', async (t) => {
  const { options } = await workspaceProject(t, { 'package.json': { name: 'mono', workspaces: ['apps/*'], scripts: { build: 'turbo run build' } },
    'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n",
    'apps/web/package.json': { name: '@acme/web', scripts: { build: 'next build', dev: 'next dev', deploy: PROD_DEPLOY } },
    'apps/api/package.json': { name: '@acme/api', scripts: { build: 'tsc', deploy: 'echo harmless' } },
    'apps/other/package.json': { name: '@other/api', scripts: { deploy: PROD_DEPLOY } } });
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of ['pnpm --filter web run build', 'pnpm --filter web dev', 'pnpm -F web run build']) assertDeployAllowed(command, { ...options, shell });
    // scope を省いた名前が複数の workspace に当たれば、すべてで判定する。
    for (const command of ['pnpm --filter web run deploy', 'pnpm --filter api run deploy']) assertDeployDenied(command, { ...options, shell });
  }
  // yarn・npm・bun は scope を省いた名前を受け付けないので、引けずに止める（今までどおり）。
  assertWorkspaceStopped('yarn workspace web build', options);
});

test('案件の根より上の読めない package.json に左右されず、宣言の workspace が多くても名前で 1 つを選ぶ形は止めない', async (t) => {
  const { root, options } = await workspaceProject(t, { 'package.json': '{ not json',
    'proj/package.json': { name: 'root', workspaces: ['apps/*'], scripts: { build: 'echo b' } }, 'proj/apps/x/package.json': { name: 'x', scripts: { build: 'tsc', lint: 'eslint .', deploy: PROD_DEPLOY } } });
  const project = { ...options, root: join(root, 'proj'), cwd: join(root, 'proj') };
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of ['yarn workspace x build', 'npm run lint --workspaces', 'npm -w apps/x run build', 'npm run build', 'pnpm -r build']) assertDeployAllowed(command, { ...project, shell });
    assertDeployDenied('yarn workspace x deploy', { ...project, shell });
  }
  // 根を渡さない時、根の中の読めない package.json は今までどおり止める。
  assertWorkspaceStopped('yarn workspace x build', { ...options, cwd: join(root, 'proj') });
  // 宣言の workspace が 40 でも、名前・場所で 1 つを選ぶ形は判定する。全部を回す形は上限で止める。
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`apps/a${index}/package.json`, { name: `a${index}`, scripts: { lint: 'eslint .', deploy: index === 3 ? PROD_DEPLOY : 'echo ok' } }]));
  const crowded = await workspaceProject(t, { 'package.json': { name: 'root', workspaces: ['apps/*'], scripts: {} }, ...many });
  assertDeployAllowed('yarn workspace a3 lint', { ...crowded.options, shell: 'bash' });
  assertDeployDenied('yarn workspace a3 deploy', { ...crowded.options, shell: 'bash' });
  assertDeployAllowed('npm -w apps/a5 run deploy', { ...crowded.options, shell: 'bash' });
  assertWorkspaceStopped('npm run lint --workspaces', crowded.options);
  // 宣言の apps/* の下に workspace でないフォルダーが 2000 あっても、名前で選ぶ形は 2 秒未満で判定する。
  for (let index = 0; index < 2000; index += 1) await mkdir(join(crowded.root, 'apps', `empty${index}`));
  const started = performance.now();
  assertDeployAllowed('yarn workspace a7 lint', { ...crowded.options, shell: 'bash' });
  assert.ok(performance.now() - started < 2000, `${Math.round(performance.now() - started)}ms`);
});


// パイプ・バックグラウンドの段の cd は元の場所との和を外へ伝えるので、段の cd が続くと場所の候補が増える。
// 候補は上限で打ち切られ、長い入力でも hook の timeout（10 秒）より十分短く返り、後ろの本番配備は止める。
test('速さ: パイプ・バックグラウンドの段の cd を 300 段並べた後の npm run deploy は 2 秒未満で判定し、止める', async (t) => {
  const { root, readScripts, isDirectory } = await traversalProject(t);
  const stages = (count, each) => Array.from({ length: count }, (_, index) => each(index)).join('');
  const inputs = {
    bash: [stages(300, index => `cd d${index} | cat; cd e${index} & `) + 'npm run deploy', stages(300, () => 'cd apps/x |& cat; cd apps/x & ') + 'npm run deploy'],
    powershell: [stages(300, index => `cd d${index} | Out-Null; cd e${index} & `) + 'npm run deploy'],
    cmd: [stages(300, index => `cd d${index} | more & `) + 'npm run deploy'],
  };
  for (const [shell, commands] of Object.entries(inputs)) {
    for (const command of commands) {
      const options = { cwd: root, readScripts, isDirectory, shell };
      for (const [name, call] of [['commandViolation', () => commandViolation(command, options)], ['deploymentIntents', () => deploymentIntents(command, options)],
        ['scriptsMentionDatabricks', () => scriptsMentionDatabricks(command, options)]]) {
        const started = performance.now();
        const result = call();
        const elapsed = performance.now() - started;
        t.diagnostic(`${shell} ${name} ${command.length} 文字: ${Math.round(elapsed)}ms`);
        assert.ok(elapsed < 2000, `${shell} ${name}: ${Math.round(elapsed)}ms`);
        // 後ろの npm run deploy（元の場所の本番配備）は、元の場所で判定するか、場所の候補が多すぎるとして止める。
        if (name === 'commandViolation') assert.match(result ?? '', /package\.json のスクリプト「deploy」の中身で判定しました。(?:本番|場所の候補)/, `${shell}: ${command.slice(-60)}`);
      }
    }
  }
});

// cd の行き先の読み違い（Git Bash の /c/…、cmd・PowerShell の空白の無い cd、PowerShell の値を取る旗、+）。
// 最上位の deploy は本番配備、apps/x・stk・+ は無害（traversalScripts と同じ）。読み手は案件の中だけを読む（一時フォルダーの祖先の package.json に左右されない）。
const harmlessScripts = { scripts: { deploy: 'echo harmless' } };
async function cdProject(t, packages = { ...traversalScripts, 'stk/package.json': harmlessScripts, '+/package.json': harmlessScripts }) {
  const project = await scriptsProject(t, packages);
  const { root } = project;
  const readScripts = directory => directory === root || directory.startsWith(root + sep) ? project.readScripts(directory) : { status: 'absent' };
  return { root, readScripts, isDirectory: isDirectoryOnDisk };
}
const PROD_SCRIPT = /package\.json のスクリプト「deploy」の中身で判定しました。本番/;
function assertDeployDenied(command, options, label = `${options.shell}: ${command}`) {
  assert.match(commandViolation(command, options) ?? '', PROD_SCRIPT, label);
  assert.deepEqual(deploymentIntents(command, options), { direct: [], wrapped: true }, label);
  assert.equal(scriptsMentionDatabricks(command, options), true, label);
}
function assertDeployAllowed(command, options, label = `${options.shell}: ${command}`) {
  assert.equal(commandViolation(command, options), null, label);
  assert.deepEqual(deploymentIntents(command, options), { direct: [], wrapped: false }, label);
  assert.equal(scriptsMentionDatabricks(command, options), false, label);
}
// C:\x\y → /c/x/y（Git Bash の書き方）。
const gitBashPath = path => path.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`).replaceAll('\\', '/');

test('win32 の bash の cd /c/…・/C/…・/cygdrive/c/…・npm --prefix /c/… を C:/… と読み、本番の deploy を止める（linux と /mnt/c/ は変えない）',
  { skip: process.platform !== 'win32' && 'ドライブのある場所は Windows でだけ作れる（/c/… の読み替え自体は shell-parse.test.mjs で全 OS で試す）' }, async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const options = { cwd: join(root, 'apps', 'x'), readScripts, isDirectory, shell: 'bash', hostPlatform: 'win32' };
  const drive = gitBashPath(root), upper = drive.replace(/^\/(\w)/, (_, letter) => `/${letter.toUpperCase()}`);
  for (const command of [`cd ${drive} && npm run deploy`, `cd ${upper}; npm run deploy`, `cd /cygdrive${drive}; npm run deploy`, `npm --prefix ${drive} run deploy`, `cd ${drive}/apps/y; npm run deploy`]) {
    assertDeployDenied(command, options);
  }
  // 逆向き（最上位は無害、apps/x が本番配備）: 最上位から /c/…/apps/x へ移った後の deploy も止める。
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  assertDeployDenied(`cd ${gitBashPath(join(reversed.root, 'apps', 'x'))} && npm run deploy`, { cwd: reversed.root, readScripts: reversed.readScripts, isDirectory, shell: 'bash', hostPlatform: 'win32' });
  // 止めすぎない: platform が linux の時の /c/… と、/mnt/c/…（WSL の形）は読み替えない（その場所は無く、元の apps/x の無害な deploy だけ）。
  for (const command of [`cd ${drive} && npm run deploy`, `cd ${upper}; npm run deploy`]) assertDeployAllowed(command, { ...options, hostPlatform: 'linux' });
  assertDeployAllowed(`cd /mnt${drive}; npm run deploy`, options);
  // /c/…/apps/x（無害）へ移った後の deploy は通す。
  assertDeployAllowed(`cd ${drive}/apps/x && npm run deploy`, { ...options, cwd: root });
});

test('cmd・PowerShell の空白の無い cd（cd..・chdir..・cd..\\..・cd/d・cd\\）の後の npm run deploy を移った先で判定して止める', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const cwd = join(root, 'apps', 'x');
  for (const command of ['cd..; cd..; npm run deploy', 'cd..\ncd..\nnpm run deploy', 'cd..\\..; npm run deploy']) assertDeployDenied(command, { cwd, readScripts, isDirectory, shell: 'powershell' });
  for (const command of ['cd.. & cd.. & npm run deploy', 'chdir.. & chdir.. & npm run deploy', 'cd..\\.. & npm run deploy', 'cd/d ..\\.. & npm run deploy', 'cd"..\\.." & npm run deploy', 'pushd..\\.. & npm run deploy']) {
    assertDeployDenied(command, { cwd, readScripts, isDirectory, shell: 'cmd' });
  }
  // cd\ はドライブの根へ移る。根の package.json を本番配備にした読み手で確かめる（作業フォルダーの apps/x は無害）。
  const top = parse(cwd).root;
  const driveScripts = directory => directory === top ? { status: 'ok', scripts: traversalScripts['package.json'].scripts } : directory === cwd ? { status: 'ok', scripts: harmlessScripts.scripts } : { status: 'absent' };
  assertDeployDenied('cd\\ & npm run deploy', { cwd, readScripts: driveScripts, isDirectory, shell: 'cmd' });
  assertDeployDenied('cd\\; npm run deploy', { cwd, readScripts: driveScripts, isDirectory, shell: 'powershell' });
  assertDeployAllowed('npm run deploy', { cwd, readScripts: driveScripts, isDirectory, shell: 'cmd' });
  // 止めすぎない: bash の cd.. は command not found で場所は動かない（元の apps/x の無害な deploy）。cmd・PowerShell の cd. はその場に留まる。
  assertDeployAllowed('cd..; npm run deploy', { cwd, readScripts, isDirectory, shell: 'bash' });
  assertDeployAllowed('cd. & npm run deploy', { cwd, readScripts, isDirectory, shell: 'cmd' });
});

test('PowerShell の値を取る旗（-ErrorAction・-StackName・-ea・-OutVariable と略称）の値を行き先と読まず、表に無い旗では元の場所も判定する', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const below = { cwd: join(root, 'apps', 'x'), readScripts, isDirectory, shell: 'powershell' };
  for (const command of ['Set-Location -ErrorAction Ignore ..\\..; npm run deploy', 'Push-Location -StackName s ..\\..; npm run deploy', 'cd -ea 0 ..\\..; npm run deploy',
    'sl -OutVariable o ..\\..; npm run deploy', 'Set-Location -Stack s ..\\..; npm run deploy', 'Set-Location -ErrorAction:Ignore ..\\..; npm run deploy', 'chdir -wa 0 ..\\..; npm run deploy']) {
    assertDeployDenied(command, below);
  }
  // bash から呼ぶ Set-Location（cmdlet）も PowerShell の決まりで読む。
  assertDeployDenied('Set-Location -ErrorAction Ignore ../..; npm run deploy', { ...below, shell: 'bash' });
  // 最上位（本番）から、行き先の無い Set-Location・失敗して動かない Set-Location（表に無い旗・曖昧な略称）の後は、最上位でも判定する。
  const top = { ...below, cwd: root };
  for (const command of ['Set-Location -StackName stk; npm run deploy', 'Push-Location -StackName stk; npm run deploy', 'Set-Location -WhatIf stk; npm run deploy', 'Set-Location -Foo stk; npm run deploy',
    'Set-Location -E Stop stk; npm run deploy', 'Set-Location -Pa stk; npm run deploy']) {
    assertDeployDenied(command, top);
  }
  // 止めすぎない: 表にある旗の後の無害な場所への移動は通す。
  for (const command of ['Set-Location -ErrorAction Ignore apps\\x; npm run deploy', 'Push-Location -StackName s apps\\x; npm run deploy', 'Set-Location -Verbose apps\\x; npm run deploy',
    'Set-Location -PassThru apps\\x; npm run deploy', 'Set-Location -Path apps\\x -ErrorAction Stop; npm run deploy', 'cd -ea 0 stk; npm run deploy']) {
    assertDeployAllowed(command, top);
  }
});

test('PowerShell の Set-Location +（-Path:+ も）は - と同じく戻る先の分からない移動として、元の場所でも判定する', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const options = { cwd: root, readScripts, isDirectory, shell: 'powershell' };
  for (const command of ['Set-Location +; npm run deploy', 'Set-Location -Path:+; npm run deploy', 'Set-Location -; npm run deploy', 'cd +; npm run deploy', 'Set-Location -Path +; npm run deploy']) {
    assertDeployDenied(command, options);
  }
  // bash の + は普通のフォルダー名（無害な deploy を持つ + へ移る）。
  assertDeployAllowed('cd +; npm run deploy', { ...options, shell: 'bash' });
});

// Git Bash の既定の mount の表では /cygdrive/c は無い場所で、cd /cygdrive/c/… は失敗して元の場所に留まる（/c/… は移る）。
test('win32 の bash の cd /cygdrive/…（最上位から無害な apps/x へ）の後は、元の最上位でも判定して止める（/c/… は通す）',
  { skip: process.platform !== 'win32' && 'ドライブのある場所は Windows でだけ作れる（読み方自体は shell-parse.test.mjs で全 OS で試す）' }, async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const drive = gitBashPath(root), upper = drive.replace(/^\/(\w)/, (_, letter) => `/${letter.toUpperCase()}`);
  const top = { cwd: root, readScripts, isDirectory, shell: 'bash', hostPlatform: 'win32' };
  for (const command of [`cd /cygdrive${drive}/apps/x; npm run deploy`, `cd /cygdrive${drive}/apps/x && npm run deploy`, `cd /cygdrive${drive}/apps/x\nnpm run deploy`,
    `cd /cygdrive${upper}/apps/x; npm run deploy`, `cd -P /cygdrive${drive}/apps/x; npm run deploy`, `pushd /cygdrive${drive}/apps/x; npm run deploy`]) {
    assertDeployDenied(command, top);
    // 存在を確かめない時（isDirectory を渡さない）も、元の場所を残す。
    assertDeployDenied(command, { ...top, isDirectory: null });
  }
  // 止めすぎない: /c/…（Git Bash で動く移動）で無害な apps/x へ移った後は通す。
  for (const command of [`cd ${drive}/apps/x; npm run deploy`, `cd ${upper}/apps/x && npm run deploy`, `cd ${drive}/apps/x\nnpm run deploy`]) {
    assertDeployAllowed(command, top);
    assertDeployAllowed(command, { ...top, isDirectory: null });
  }
});

test('npm --prefix /cygdrive/x/… は読み替えた場所と書いたままの場所の両方で判定する', () => {
  // 読み手は 1 つの場所だけに本番の deploy を持つ。どちらの読み方の場所に本番があっても止める（読み替える前の判定より弱くならない）。
  // 書いたままの場所は node の読み方（今のドライブの \cygdrive\x\…）。Git Bash の実際の / は Git の導入先で、その読み替えは別に行う。
  const cwd = resolve(realpathSync(tmpdir()), 'harness-cygdrive-prefix');
  const translated = resolve(cwd, 'Q:/proj'), written = resolve(cwd, '/cygdrive/q/proj');
  const reader = production => directory => directory === production ? { status: 'ok', scripts: traversalScripts['package.json'].scripts } : { status: 'absent' };
  for (const production of [translated, written]) {
    for (const command of ['npm --prefix /cygdrive/q/proj run deploy', 'npm run deploy --prefix /cygdrive/q/proj', 'npm --prefix=/cygdrive/q/proj run deploy']) {
      assertDeployDenied(command, { cwd, readScripts: reader(production), shell: 'bash', hostPlatform: 'win32' }, `${production}: ${command}`);
    }
  }
  // 止めすぎない: 本番がどちらの場所にも無ければ通す。/c/… は読み替えた場所だけ（その場所の無害な deploy）。
  assertDeployAllowed('npm --prefix /cygdrive/q/proj run deploy', { cwd, readScripts: reader(resolve(cwd, 'elsewhere')), shell: 'bash', hostPlatform: 'win32' });
  assertDeployAllowed('npm --prefix /q/proj run deploy', { cwd, readScripts: reader(resolve(cwd, '/q/proj')), shell: 'bash', hostPlatform: 'win32' });
  assertDeployDenied('npm --prefix /q/proj run deploy', { cwd, readScripts: reader(translated), shell: 'bash', hostPlatform: 'win32' });
});

test('Set-Location 系で -StackName と行き先を並べた形（失敗して動かない）の後は、元の最上位でも判定して止める', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const top = { cwd: root, readScripts, isDirectory, shell: 'powershell' };
  for (const command of ['Set-Location -StackName s apps\\x; npm run deploy', 'sl -s s apps\\x; npm run deploy', 'cd -StackName s apps\\x; npm run deploy', 'Set-Location -StackName s -Path apps\\x; npm run deploy',
    'Set-Location -Path apps\\x -StackName s; npm run deploy', 'chdir -Stack s apps\\x; npm run deploy', 'Set-Location -StackName:s apps\\x; npm run deploy', 'Set-Location -UseTransaction apps\\x; npm run deploy']) {
    assertDeployDenied(command, top);
  }
  // bash から呼ぶ Set-Location も同じ。
  assertDeployDenied('Set-Location -StackName s apps/x; npm run deploy', { ...top, shell: 'bash' });
  // 止めすぎない: Push-Location（pushd）は -StackName と行き先を並べても移る（無害な apps/x の deploy）。
  for (const command of ['Push-Location -StackName s apps\\x; npm run deploy', 'pushd -StackName s apps\\x; npm run deploy', 'Push-Location -Path apps\\x -StackName s; npm run deploy']) {
    assertDeployAllowed(command, top);
  }
});

test('cmd の /d に続けた行き先（cd/d..\\..・cd /d..\\..・cd /D"..\\.."・chdir/d..）の後の npm run deploy を移った先で判定して止める', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const below = { cwd: join(root, 'apps', 'x'), readScripts, isDirectory, shell: 'cmd' };
  for (const command of ['cd/d..\\.. & npm run deploy', 'cd /d..\\.. & npm run deploy', 'cd /D"..\\.." & npm run deploy', 'cd/d"..\\.." & npm run deploy', 'chdir/d.. & chdir/d.. & npm run deploy',
    'cd /d..\\.. && npm run deploy']) {
    assertDeployDenied(command, below);
  }
  // pushd は /d を受け付けず、構文エラーで元の場所に留まる（下の cmd の pushd の /d の試験）。/d を外して移った場合の先（最上位）も候補に残すので止める。
  assertDeployDenied('pushd/d..\\.. & npm run deploy', below);
  // 止めすぎない: 最上位から /d と行き先を離して書いた無害な apps\x への移動、/d に続けた apps\x への移動は通す。
  for (const command of ['cd /d apps\\x & npm run deploy', 'cd /dapps\\x & npm run deploy', 'cd/d apps\\x & npm run deploy']) assertDeployAllowed(command, { ...below, cwd: root });
});

// cmd の /d は cd・chdir の最初の引数の先頭の 1 つだけが切り替え。pushd の /d・2 つ目の /d・行き先の後ろの /d は
// 構文エラーかパスが見つからない失敗で元の場所に留まる（2026-11-08 手元の cmd で観測: pushd/d..・pushd /d ..・cd /d/d ..\..・cd /d /D..・chdir /d /D.. は構文エラー、
// cd /D.. /d はパスが見つからない。どれも場所は動かず、& の後ろは実行される）。移った先と元の場所の両方を候補にする。
test('cmd の pushd の /d・2 つ目の /d・行き先の後ろの /d（失敗して動かない）の後は、元の場所でも判定して止める', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const top = { cwd: root, readScripts, isDirectory, shell: 'cmd' };
  const forms = ['pushd/d..', 'pushd /d..', 'pushd /dapps\\x', 'pushd/dapps\\x', 'pushd /d apps\\x', 'cd /d/d apps\\x', 'cd /d /D..', 'cd /D.. /d', 'pushd /D..', 'chdir /d /D..',
    'cd /d/d..', 'cd /d /d apps\\x', 'chdir/d/d apps\\x'];
  for (const form of forms) {
    for (const command of [`${form} & npm run deploy`, `${form}\nnpm run deploy`]) {
      assertDeployDenied(command, top);
      // 存在を確かめない時（isDirectory を渡さない）も、元の場所を残す。
      assertDeployDenied(command, { ...top, isDirectory: null });
    }
  }
  // 逆向き（最上位は無害、apps/x が本番配備）: apps/x から上へ移ったつもりの形も、元の apps/x で判定して止める。
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  const below = { cwd: join(reversed.root, 'apps', 'x'), readScripts: reversed.readScripts, isDirectory, shell: 'cmd' };
  for (const command of ['pushd/d.. & npm run deploy', 'cd /d/d ..\\.. & npm run deploy', 'pushd /d..\\.. & npm run deploy', 'cd /d /D..\\.. & npm run deploy', 'cd /D..\\.. /d & npm run deploy',
    'pushd/d..\nnpm run deploy', 'cd /d/d ..\\..\nnpm run deploy']) {
    assertDeployDenied(command, below);
  }
  // 止めすぎない: cd・chdir の最初の /d（離した形・続けた形・空白の無い形）と、/d の無い pushd での無害な apps\x への移動は通す。
  for (const command of ['cd /d apps\\x & npm run deploy', 'cd /dapps\\x & npm run deploy', 'cd/d apps\\x & npm run deploy', 'pushd apps\\x & npm run deploy', 'chdir /D apps\\x & npm run deploy',
    'cd/dapps\\x & npm run deploy', 'cd /d apps\\x\nnpm run deploy']) {
    assertDeployAllowed(command, top);
  }
});

// cmd の動詞の直後が引用符の cd（cd"..\.." は内部コマンドとして認識されない）と、行き先の後ろに語が残る cd
// （cd /d.. extra はパスが見つからない）は、どれも場所が動かない（2026-11-08 手元の cmd で観測。& の後ろは実行される）。移った先と元の場所の両方を候補にする。
test('cmd の動詞の直後が引用符の cd・行き先の後ろに語が残る cd（失敗して動かない）の後は、元の場所でも判定して止める', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const top = { cwd: root, readScripts, isDirectory, shell: 'cmd' };
  const forms = ['cd"..\\.."', 'cd".."', 'chdir"..\\.."', 'pushd".."', 'cd"\\"', 'cd"/d.."', 'cd"/dapps\\x"', 'cd".\\apps\\x"', 'CD"..\\.."',
    'cd /d.. extra', 'cd/d.. extra', 'cd /dapps\\x extra', 'cd /d ..\\.. extra', 'cd .. extra', 'chdir apps\\x extra', 'pushd apps\\x extra', 'cd apps\\x extra'];
  for (const form of forms) {
    for (const command of [`${form} & npm run deploy`, `${form}\nnpm run deploy`]) {
      assertDeployDenied(command, top);
      // 存在を確かめない時（isDirectory を渡さない）も、元の場所を残す。
      assertDeployDenied(command, { ...top, isDirectory: null });
    }
  }
  // 逆向き（最上位は無害、apps/x が本番配備）: apps/x から上へ移ったつもりの形も、元の apps/x で判定して止める。
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  const below = { cwd: join(reversed.root, 'apps', 'x'), readScripts: reversed.readScripts, isDirectory, shell: 'cmd' };
  for (const form of ['cd"..\\.."', 'chdir"..\\.."', 'pushd"..\\.."', 'cd"/d..\\.."', 'cd /d..\\.. extra', 'cd ..\\.. extra', 'pushd ..\\.. extra']) {
    for (const command of [`${form} & npm run deploy`, `${form}\nnpm run deploy`]) assertDeployDenied(command, below);
  }
  // 止めすぎない: /d の後ろの引用符（cd/d"apps\x"）・リダイレクト・末尾の空白は移る（無害な apps\x の deploy）。
  for (const command of ['cd/d"apps\\x" & npm run deploy', 'cd /D"apps\\x" & npm run deploy', 'cd apps\\x >nul & npm run deploy', 'cd /d apps\\x 2>nul & npm run deploy',
    'cd apps\\x   & npm run deploy', 'cd "apps\\x" & npm run deploy', 'cd apps\\x\nnpm run deploy']) {
    assertDeployAllowed(command, top);
  }
});

// 語全体や動詞の手前・途中に引用符・^ がある cmd の cd（"cd..\.."・c"d".\apps\x・c^d"..\.."）は内部コマンドとして認識されず、
// PowerShell の引用符で始まる最初の語（"cd.."・'cd\'）は文字列を出力するだけで、どれも場所は動かない（2026-11-08 手元の cmd と Windows PowerShell 5.1 で観測）。
// どれも場所を動かさないので、元の場所を判定の候補に残す（移った先も候補に残る）。元の場所の本番 deploy を止める。
test('引用符・^ を動詞に掛けた cmd の cd と、引用符で始まる PowerShell の最初の語の後は、元の場所の本番 deploy を止める', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  // 最上位が本番配備。最上位から無害な apps\x へ移ったつもりの形。
  const top = { cwd: root, readScripts, isDirectory };
  const cmdTop = ['"cd.\\apps\\x"', 'c"d".\\apps\\x', '"c"d.\\apps\\x', '"cd.\\apps"\\x', 'c""d.\\apps\\x', 'c^d".\\apps\\x"', '"cd.."'];
  const psTop = ['"cd.."', "'cd\\'", '"cd.\\apps\\x"'];
  // apps\x が本番配備（最上位は無害）。apps\x から上へ移ったつもりの形。
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  const below = { cwd: join(reversed.root, 'apps', 'x'), readScripts: reversed.readScripts, isDirectory };
  const cmdBelow = ['"cd..\\.."', '"cd.."', 'c"d"..\\..', 'c"hdir"..\\..', 'pus"hd"..\\..', '"cd.."\\..', 'c^d"..\\.."', '"chdir..\\.."'];
  const psBelow = ['"cd.."', "'cd..'", '"cd\\"', "'cd\\'", '"cd..\\.."', '$x = "cd.."'];
  for (const [forms, options] of [[cmdTop, top], [cmdBelow, below]]) {
    for (const form of forms) {
      for (const command of [`${form} & npm run deploy`, `${form}\nnpm run deploy`]) {
        assertDeployDenied(command, { ...options, shell: 'cmd' });
        // 存在を確かめない時（isDirectory を渡さない）も、元の場所を残す。
        assertDeployDenied(command, { ...options, shell: 'cmd', isDirectory: null });
      }
    }
  }
  for (const [forms, options] of [[psTop, top], [psBelow, below]]) {
    for (const form of forms) {
      for (const command of [`${form}; npm run deploy`, `${form}\nnpm run deploy`]) {
        assertDeployDenied(command, { ...options, shell: 'powershell' });
        assertDeployDenied(command, { ...options, shell: 'powershell', isDirectory: null });
      }
    }
  }
  // 止めすぎない（実機で移ることを確かめ済み）: cmd の cd.."\.."（apps\x から最上位の無害な deploy へ）・cd/d"apps\x"・cd /D"apps\x"（最上位から無害な apps\x へ）、
  // PowerShell の cd".."・& "cd.."（2 回で apps\x から最上位へ）。
  for (const command of ['cd.."\\.." & npm run deploy', 'cd.."\\.."\nnpm run deploy']) assertDeployAllowed(command, { ...below, shell: 'cmd' });
  for (const command of ['cd/d"apps\\x" & npm run deploy', 'cd /D"apps\\x" & npm run deploy', 'cd/d"apps\\x"\nnpm run deploy']) assertDeployAllowed(command, { ...top, shell: 'cmd' });
  for (const command of ['cd".."; cd".."; npm run deploy', '& "cd.."; & "cd.."; npm run deploy', '& "cd.."\n& "cd.."\nnpm run deploy', ". 'cd..'; . 'cd..'; npm run deploy"]) {
    assertDeployAllowed(command, { ...below, shell: 'powershell' });
  }
});

test('スクリプトの中の git の hook の迂回も止め、ほかの git のスクリプトは止めない', async (t) => {
  const { root, readScripts } = await scriptsProject(t, runnerScripts);
  const scripts = (text, options = {}) => commandViolation(text, { cwd: root, readScripts, ...options });
  for (const command of ['npm run nv', 'pnpm nv', 'yarn nv', 'bun run nv', 'npm run hp', 'npm run nvenv', 'npm run nvnest']) assert.match(scripts(command) ?? '', GIT_HOOKS, command);
  assert.match(scripts('npm run nv', { shell: 'powershell' }) ?? '', GIT_HOOKS);
  // 後片付けのスクリプト（git clean・reset --hard）と、読み取り・通常のコミットは、スクリプトの中では止めない（hook の迂回だけを当てる）。
  for (const command of ['npm run clean', 'npm run reset', 'npm run hpread', 'npm run commit']) assert.equal(scripts(command), null, command);
});

test('値なしの git config core.hooksPath は読み取りとして通し、書込み・削除は止める', () => {
  for (const command of ['git config core.hooksPath', 'git config --local core.hooksPath', 'git config --show-origin core.hooksPath', 'git config --type path core.hooksPath']) assert.equal(judge(command), null, command);
  assert.equal(judge('git config core.hooksPath', { shell: 'powershell' }), null);
  for (const command of ['git config unset core.hooksPath', 'git config --unset-all core.hooksPath', 'git config --replace-all core.hooksPath x', 'git config --add core.hooksPath x', 'git config core.hooksPath ""',
    'git config --local core.hooksPath x', 'git config --unset core.hooksPath']) {
    assert.match(judge(command) ?? '', GIT_HOOKS, command);
  }
});

test('クラスターの起動を許した後も api のほかの判定を当て、REST のパスは正規化してから判定する', () => {
  const permitted = clusterPlatform(true);
  // 許した開発の環境でも、パスの中に権限・停止・SQL があれば止める（クラスターの起動を許さない時と同じく止まる）。
  assert.match(judge('databricks api put /api/2.0/clusters/start/../../permissions/clusters/x --json x --profile DEV', { platform: permitted }) ?? '', /権限/);
  assert.match(judge('databricks api post /api/2.0/clusters/start/../../pipelines/x/stop --json x --profile DEV', { platform: permitted }) ?? '', /停止/);
  assert.match(judge('databricks api post /api/2.0/clusters/start/../../sql/statements --json \'{"statement":"DROP TABLE x"}\' --profile DEV', { platform: permitted }) ?? '', /DROP/);
  assert.equal(judge('databricks api post /api/2.0/clusters/start --json \'{"cluster_id":"x"}\' --profile DEV', { platform: permitted }), null);
  assert.equal(judge('databricks api post api/2.0/clusters/start/ --json \'{"cluster_id":"x"}\' --profile DEV', { platform: permitted }), null);
  // 先頭の / 無し・連続の /・大文字・末尾の /・クエリ・.. を含む書き方も、クラスターの起動として止める（決め事なし）。
  const variants = ['databricks api post api/2.0/clusters/start --json x', 'databricks api post /api/2.0//clusters/start --json x', 'databricks api post /API/2.0/Clusters/Start --json x',
    'databricks api post /api/2.0/clusters/start/ --json x', 'databricks api post "/api/2.0/clusters/start?x=1" --json x', 'databricks api post /api/2.0/foo/../clusters/start --json x',
    'databricks api post //api/2.1/clusters/create --json x', 'curl -X POST https://x//api/2.0//clusters/start -d x', 'curl -X POST https://x/API/2.0/clusters/start -d x', 'curl -X POST https://x/api/2.0/clusters/start/ -d x',
    'curl -X POST "https://x/api/2.0/clusters/edit?y=1" -d x', 'curl -X POST https://x/api/2.0/./clusters/restart -d x'];
  for (const command of variants) assert.match(judge(command) ?? '', CLUSTER, command);
  assert.match(judge('Invoke-RestMethod -Method Post -Uri https://x//api/2.0//clusters/start -Body x', { shell: 'powershell' }) ?? '', CLUSTER);
  // 既存の削除・権限の判定も同じ正規化を通る。読み取りは止めない。
  assert.match(judge('databricks api post api/2.0//jobs/delete --json x') ?? '', /削除/);
  assert.match(judge('curl -X POST https://x/API/2.0/permissions/jobs/1 -d x') ?? '', /権限/);
  for (const command of ['databricks api get api/2.0/clusters/get?cluster_id=x', 'curl https://x//api/2.0//clusters/list', 'databricks api get /API/2.0/clusters/list']) assert.equal(judge(command), null, command);
});

test('REST のパスの %XX は、戻さない形・1回・2回戻した形のどれでも判定する', () => {
  const permitted = clusterPlatform(true);
  for (const command of ['databricks api post /api/2.0/clusters/st%61rt --json x', 'databricks api post /api/2.0/clusters%2Fstart --json x', 'databricks api post /api/2.0/clusters%252Fstart --json x',
    'databricks api post /api/2.0/clusters%2fcreate --json x', 'databricks api post /api/2.0/clusters%2Fstart?x=%zz --json x', 'curl -X POST https://x/api/2.0/clusters/st%61rt -d x']) {
    assert.match(judge(command) ?? '', CLUSTER, command);
  }
  // 起動を許した決め事でも、戻した形の権限・停止は止める。
  for (const command of ['databricks api put /api/2.0/perm%69ssions/clusters/x --json x --profile DEV', 'databricks api put /api/2.0/permissions%2Fclusters/x --json x --profile DEV',
    'databricks api put /api/2.0/clusters/start/..%2F..%2Fpermissions/clusters/x --json x --profile DEV', 'databricks api put /api/2.0/clusters/start/%2E%2E/%2E%2E/permissions/clusters/x --json x --profile DEV',
    'databricks api put /api/2.0/clusters/start/..%252F..%252Fpermissions/clusters/x --json x --profile DEV']) {
    assert.match(judge(command, { platform: permitted }) ?? '', /権限/, command);
  }
  assert.match(judge('databricks api post /api/2.0/pipelines/x/st%6Fp --json x') ?? '', /停止/);
  // 読み取りと、許した起動はそのまま通す。
  for (const command of ['databricks api get /api/2.0/clusters/get?cluster_id=x', 'databricks api get /api/2.0/clusters%2Flist', 'databricks api get /api/2.0/clusters/get?cluster_id=a%2Fb']) assert.equal(judge(command), null, command);
  assert.equal(judge('databricks api post /api/2.0/clusters/st%61rt --json x --profile DEV', { platform: permitted }), null);
});

test('hook はスクリプトの中身・クラスターの起動を決め事で判定し、決め事のある案件では包んだ配備として止める', async (t) => {
  const root = await fixture(t, { tools: true });
  await installWorkloadCatalog(root);
  await writeFile(join(root, 'package.json'), JSON.stringify(deployScripts['package.json']));
  const policy = (command, provider = 'claude') => {
    const payload = provider === 'claude' ? { tool_name: 'Bash', tool_input: { command } } : { toolName: 'powershell', toolArgs: { command } };
    const result = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), 'policy', '--provider', provider], {
      cwd: root, encoding: 'utf8', shell: false, timeout: 20_000, input: JSON.stringify(payload),
      env: { ...process.env, HARNESS_LOOP_ID: '', HARNESS_SESSION_ID: '', HARNESS_DRIVE_ID: '', DATABRICKS_CONFIG_PROFILE: '', DATABRICKS_HOST: '' },
    });
    assert.equal(result.status, 0, result.stderr);
    const output = result.stdout.trim() ? JSON.parse(result.stdout) : {};
    return { decision: output.hookSpecificOutput?.permissionDecision ?? output.permissionDecision ?? 'allow', reason: output.hookSpecificOutput?.permissionDecisionReason ?? output.permissionDecisionReason ?? '' };
  };
  for (const provider of ['claude', 'copilot']) {
    // 決め事なし: 中身の配備先の名前で判定する。クラスターの起動は止める。
    assert.equal(policy('npm run deploy:dev', provider).decision, 'allow', provider);
    assert.equal(policy('npm run build', provider).decision, 'allow', provider);
    assert.equal(policy('npm run deploy', provider).decision, 'deny', provider);
    assert.equal(policy('npm run deploy:dev -- -t prod', provider).decision, 'deny', provider);
    assert.match(policy('databricks clusters start x --profile DEV', provider).reason, CLUSTER, provider);
    assert.match(policy('npm run cluster', provider).reason, CLUSTER, provider);
  }
  // 決め事あり（欄なし）: npm run deploy:dev は包んだ配備として止まる。クラスターの起動は止まる。
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules(), null, 2));
  for (const provider of ['claude', 'copilot']) {
    const result = policy('npm run deploy:dev', provider);
    assert.equal(result.decision, 'deny', provider); assert.equal(result.reason, PLATFORM_REASON.wrapped, provider);
    assert.equal(policy('npm run build', provider).decision, 'allow', provider);
    assert.match(policy('databricks clusters start x --profile DEV', provider).reason, CLUSTER, provider);
  }
  // 開発の環境に agentMayStartCluster: true: プロファイルを明示した起動は通り、本番らしいプロファイル・明示なしは止める。
  const permitted = rules(); permitted.environments[0].rules.agentMayStartCluster = true;
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(permitted, null, 2));
  for (const provider of ['claude', 'copilot']) {
    assert.equal(policy('databricks clusters start x --profile DEV', provider).decision, 'allow', provider);
    assert.equal(policy('databricks clusters start x --profile PROD', provider).decision, 'deny', provider);
    assert.equal(policy('databricks clusters start x', provider).decision, 'deny', provider);
    // スクリプトの中身だけに databricks がある時も決め事を読む（npm run cluster は中身の --profile DEV で通る）。
    assert.equal(policy('npm run cluster', provider).decision, 'allow', provider);
  }
  // 本番の環境に true を書いた決め事は読めない扱い（配備・実行・起動はすべて止まる）。
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(withProduction({ rules: { agentMayStartCluster: true } }), null, 2));
  assert.equal(policy('databricks clusters start x --profile DEV').decision, 'deny');
  // 読めない package.json ではスクリプトの実行を止める。
  await rm(join(root, 'platform.config.json'));
  await writeFile(join(root, 'package.json'), '{ "scripts": ');
  assert.match(policy('npm test').reason, /JSON として読めない/);
  assert.equal(policy('npm ci').decision, 'allow');
});

// 利用者が確認中のサーバーを、port・プログラム名で探して止める形は止め、自分が起動したプロセスを控えた PID で止める形は通す。
const SERVER_STOP = /別の port で起動[\s\S]*控えた PID/;
test('port・プログラム名で探して止めるコマンドを bash・cmd・PowerShell で止め、PID を明示した停止と読み取りは通す', () => {
  const bash = ['kill -9 $(lsof -ti:8000)', 'kill -9 `lsof -ti:8000`', 'lsof -ti:8000 | xargs kill -9', 'PID=$(lsof -ti:8000); kill $PID', 'npx kill-port 8000', 'fuser -k 8000/tcp',
    'pkill node', 'killall node', 'kill -9 -1', 'bash -c "pkill node"', 'for p in $(pgrep node); do kill $p; done', 'kill -- -1234', 'kill 0', 'sudo pkill -f "node server"', 'npx dotenv -- pkill node',
    'taskkill /F /IM node.exe', 'taskkill //F //IM node.exe', 'taskkill -f -im node.exe', 'cmd /c taskkill /F /IM node.exe', 'powershell -Command "Stop-Process -Name node"'];
  for (const command of bash) assert.match(judge(command) ?? '', SERVER_STOP, `bash: ${command}`);
  const cmd = ['taskkill /F /IM node.exe', 'taskkill //F //IM node.exe', 'cmd /c taskkill /F /IM node.exe', 'taskkill /FI "IMAGENAME eq node.exe"',
    'for /f "tokens=5" %a in (\'netstat -ano ^| findstr :8000\') do taskkill /PID %a /F'];
  for (const command of cmd) assert.match(judge(command, { shell: 'cmd' }) ?? '', SERVER_STOP, `cmd: ${command}`);
  const powershell = ['Stop-Process -Name node', 'spps -n node', 'kill -Name node', 'kill -n node', 'Stop-Process -Name:node', 'Get-Process node | Stop-Process -Force',
    'Stop-Process -Id (Get-NetTCPConnection -LocalPort 8000).OwningProcess', 'Get-NetTCPConnection -LocalPort 8000 | ForEach-Object { Stop-Process -Id $_.OwningProcess }',
    'powershell -Command "Stop-Process -Name node"', 'pkill node', 'taskkill /F /IM node.exe', 'kill -9 $(lsof -ti:8000)'];
  for (const command of powershell) assert.match(judge(command, { shell: 'powershell' }) ?? '', SERVER_STOP, `powershell: ${command}`);
  // 版を付けて呼ぶ形（npx kill-port@latest、bunx kill-port@1.6.1）も、プログラム名の末尾の @版 を外して同じに止める。
  const versioned = ['npx -y kill-port@latest 8000', 'npx kill-port@latest 8000', 'npx -y kill-port@2 8000', 'pnpm dlx kill-port@latest 8000', 'bunx kill-port@1.6.1 8000', 'npx -p kill-port@latest kill-port 8000'];
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of versioned) assert.match(judge(command, { shell }) ?? '', SERVER_STOP, `${shell}: ${command}`);
    // 版の指定でも、入れる・調べるだけの形（実行する位置に無い）と、ほかの道具を版付きで呼ぶ形は通す。
    for (const command of ['npm i -D kill-port@2 cross-env', 'npm view kill-port@latest', 'pnpm add kill-port@2', 'npx eslint@9 src']) assert.equal(judge(command, { shell }), null, `${shell}: ${command}`);
  }
  // PID を明示した停止、読み取り、コンテナの停止、文言の中の語は通す。bash の kill -n 9 はシグナルの番号。
  const passing = ['kill 12345', 'kill -9 12345', 'kill %1', 'kill $!', 'kill -0 1234', 'kill $(cat .pid)', 'kill $PID', 'kill -n 9 1234', 'taskkill /PID 1234 /F /T',
    'lsof -i :8000', 'pgrep node', 'docker stop pg', 'git commit -m "fix: pkill の代わりに PID で止める"', 'echo "pkill node"', 'grep -rn pkill scripts', 'command -v pkill', 'kill -l',
    'npm run dev -- --port 5174 & echo $! > .dev.pid'];
  for (const command of passing) assert.equal(judge(command), null, `bash: ${command}`);
  for (const command of ['taskkill /PID 1234 /F /T', 'kill 12345', 'netstat -ano | findstr :8000']) assert.equal(judge(command, { shell: 'cmd' }), null, `cmd: ${command}`);
  const passingPowerShell = ['Stop-Process -Id 1234', 'Stop-Process 1234', 'Stop-Process -Id 1234 -Force -ErrorAction SilentlyContinue', 'kill 12345', 'kill -n 9 1234', 'kill $PID',
    'Get-Process node', 'Get-Command Stop-Process', 'lsof -i :8000'];
  for (const command of passingPowerShell) assert.equal(judge(command, { shell: 'powershell' }), null, `powershell: ${command}`);
});

// DB の削除は名前を問わず止める（_test の例外は作らない）。SQL の DROP DATABASE はこれまでどおり sql の理由で止まる。
test('dropdb と mysqladmin drop を DB の削除として止め、psql の DROP DATABASE は従来どおり止める', () => {
  const DATABASE_DROP = /試験用のデータベースを作り、接続先に明示/;
  for (const command of ['dropdb budget_entry', 'dropdb --if-exists budget_entry_test', 'mysqladmin -f drop x', 'bash -c "dropdb budget_entry"', 'docker exec pg dropdb budget_entry']) {
    assert.match(judge(command) ?? '', DATABASE_DROP, `bash: ${command}`);
  }
  assert.match(judge('dropdb budget_entry', { shell: 'powershell' }) ?? '', DATABASE_DROP, 'powershell: dropdb budget_entry');
  assert.match(judge('dropdb budget_entry', { shell: 'cmd' }) ?? '', DATABASE_DROP, 'cmd: dropdb budget_entry');
  assert.match(judge('psql -c "DROP DATABASE x"') ?? '', /データの削除（DROP/);
  for (const command of ['createdb budget_entry_test', 'mysqladmin status', 'dropdb --help', 'command -v dropdb']) assert.equal(judge(command), null, command);
});

// 既存の枝を上書きする git の操作（branch の強制の付け替え・改名・複写、checkout -B・switch -C・worktree add -B）と、
// checkout -fb・switch -fc（作業中の変更を捨てる）を、旗の束・長い旗の省略形・-C の前置き・cd の後ろ・PowerShell でも止める。
test('既存の枝を上書きする branch・checkout・switch・worktree add を止め、上書きしない形は通す', () => {
  const GIT = /破壊的なGit操作/;
  const overwrite = ['git branch -f main HEAD~3', 'git branch --force main X', 'git branch --forc main X', 'git branch -f x', 'git branch -f x HEAD',
    'git branch -M a main', 'git branch -C a main', 'git branch -m -f a main', 'git branch --move --force a main', 'git branch -c -f a main', 'git branch --copy --force a main',
    'git branch -fM a main', 'git branch -Mf a main', 'git branch -qM a main', 'git branch --mov --forc a main', 'git branch -f --track main a', 'git branch -f -- main X',
    'git checkout -B main X', 'git checkout -fB main X', 'git checkout -qB main X', 'git checkout -fb x',
    'git switch -C main X', 'git switch --force-create main X', 'git switch --force-c main X', 'git switch -qC main X', 'git switch -fc x',
    'git worktree add -B main ../w X', 'git -C D:/x branch -f main HEAD~3', 'cd x && git branch -M a main',
    // 名前を続けて書く形（-B<name>・-C<name>）。名前に英字以外（/・数字・-）が入っても止める。
    'git switch -Cfeature/x X', 'git switch -Cmain2 X', 'git switch -Crelease-1 X',
    'git checkout -Bfeature/x X', 'git checkout -Bmain2 X', 'git checkout -qBfeature/x X',
    'git worktree add -Bfeature/x ../w X', 'git worktree add -Bmain2 ../w X',
    'git switch -fcfeature/x', 'git checkout -fbfeature/x',
    // --discard-changes の省略形（--di から）。
    'git switch --discard-c x', 'git checkout --discard-ch x', 'git switch --di x',
    // branch の -u に値を続けて書く束でも、-u より前の f は旗として読む（止めすぎの受け入れの git branch -f -u origin/x と同じ扱い）。
    'git branch -fuorigin/main'];
  for (const command of overwrite) assert.match(judge(command) ?? '', GIT, command);
  assert.match(judge('git branch -M a main', { shell: 'powershell' }) ?? '', GIT, 'powershell: git branch -M a main');
  const normal = ['git branch -m a b', 'git branch -c a b', 'git branch -u origin/x', 'git branch --show-current', 'git branch -d x', 'git branch -vv', 'git branch -a',
    'git checkout -b x', 'git checkout -bBugfix', 'git checkout main', 'git switch -c x', 'git switch --create x', 'git switch main',
    'git worktree add -b x ../w', 'git worktree add ../w main',
    // 値を取る -b・-c の後ろに名前を続けて書く形（名前に英字以外が入っても、名前の中の B・C・f を旗として読まない）。
    'git checkout -bfix/x', 'git switch -cfeature/x', 'git checkout -b fix-1', 'git switch -cfix2', 'git worktree add -bfix/x ../w',
    'git switch --detach x', 'git switch -d x',
    // branch の -u に値を続けて書く形（値の中の f・M・C を旗として読まない）と、--sort の値。
    'git branch -uorigin/feature', 'git branch -uorigin/fix-M', 'git branch --sort -refname', 'git branch --sort -symref',
    // git branch の強制削除の試験の止めない形（git branch -f x HEAD を除く）。
    'git branch --delete x', "git branch --format '%(refname)' -d x", 'git branch -d -- -f', 'git branch --format=%(refname) -d -- -f'];
  for (const command of normal) assert.equal(judge(command), null, command);
});

// 参照・タグ・reflog・到達できない commit を消す git の操作（update-ref・tag -d / -f・reflog expire / delete / drop・gc --prune=・prune・
// repack -a -d・期限つきの repack --cruft / -A・filter-repo、全体の旗 -c gc.pruneExpire と同じキーの環境変数など）を、-C の前置き・cd の後ろ・bash -c・PowerShell でも止める。読み取りと既定の期限の形は通す。
test('参照・タグ・reflog・到達できない commit を消す git の操作を止め、消さない形は通す', () => {
  const GIT = /破壊的なGit操作/;
  const destroy = ['git update-ref -d refs/heads/x', 'git update-ref --no-deref -d HEAD', 'git update-ref refs/heads/main HEAD~3', 'git update-ref --stdin',
    'git -C D:/x update-ref -d refs/heads/x',
    'git tag -d v1', 'git tag --delete v1', 'git tag --del v1', 'git tag -f v1 X', 'git tag --force v1 X', 'cd x && git tag -d v1', 'bash -c "git tag -d v1"',
    'git reflog expire --expire=now --all', 'git reflog expire --expire now --all', 'git reflog expire --expire-unreachable=now --all', 'git reflog expire --expire-u=now --all',
    'git reflog delete HEAD@{1}', 'git reflog drop --all', 'git reflog drop refs/heads/main',
    'git gc --prune=now', 'git gc --prune=all', 'git gc --aggressive --prune=now', 'git gc --pru=now', 'git -c gc.pruneExpire=now gc',
    // 環境変数で期限を差し替える形（core.hooksPath と同じ読み方）。
    'GIT_CONFIG_PARAMETERS="\'gc.pruneExpire\'=\'now\'" git gc', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=gc.pruneExpire GIT_CONFIG_VALUE_0=now git gc',
    'git prune', 'git prune --expire=now',
    'git repack -a -d', 'git repack -ad',
    // 到達できない object を残す旗（--cruft・-A）でも、期限の旗で今すぐ消す形。
    'git repack -a -d --cruft --cruft-expiration=now', 'git repack --cruft -d --cruft-expiration=now', 'git repack --cruft -d --cruft-expiration now',
    'git repack -A -d --unpack-unreachable=now', 'git repack -A -d --unpack-unreachable now',
    // repack の期限の false は「消さない」ではない（git 2.53 で消えた）。never だけを通す。
    'git repack -A -d --unpack-unreachable=false', 'git repack -A -d --unpack-unreachable=FALSE', 'git repack -a -d --cruft --cruft-expiration=false',
    // dry-run は後の --no-dry-run（前方一致 --no-d）で取り消され、--end-of-options の後ろの -n は参照の名前。
    'git reflog delete -n --no-dry-run HEAD@{1}', 'git reflog delete --dry-run --no-d HEAD@{1}', 'git reflog expire -n --no-dry-run --expire=now --all',
    'git prune -n --no-dry-run', 'git prune --dry-run --no-d', 'git reflog delete --end-of-options HEAD@{1} -n', 'git reflog expire --expire=now --all --end-of-options -n',
    // 残す旗の打ち消し、値を取る旗の値になった残す旗、期限の旗の値になった --cruft。
    'git repack -a -d --cruft --no-cruft', 'git repack -a -d -k --no-keep-unreachable',
    'git repack -a -d --keep-pack -k', 'git repack -a -d --keep-pack -A', 'git repack -a -d --keep-pack --cruft',
    'git repack -a -d --unpack-unreachable --cruft', 'git repack -A -d --unpack-unreachable --cruft', 'git repack -a -d --cruft --cruft-expiration --cruft',
    // -- と --end-of-options の後ろの -k は git が旗として読まない（git 2.53 で消えた）。
    'git repack -a -d -- -k', 'git repack -a -d --end-of-options -k',
    'git filter-repo --path x'];
  for (const command of destroy) assert.match(judge(command) ?? '', GIT, command);
  assert.match(judge('git tag -d v1', { shell: 'powershell' }) ?? '', GIT, 'powershell: git tag -d v1');
  const normal = ['git gc', 'git gc --prune', 'git gc --aggressive', 'git gc --prune=never',
    'git reflog', 'git reflog show', 'git reflog expire --all', 'git reflog expire --expire=never --all', 'git reflog expire -n --expire=now --all',
    'git tag v1', 'git tag -a -m x v1', 'git tag -l', 'git tag -n1', 'git tag -m "fix -d" v1',
    'git reflog delete --dry-run HEAD@{1}', 'git reflog delete -n HEAD@{1}',
    'GIT_CONFIG_PARAMETERS="\'gc.pruneExpire\'=\'never\'" git gc', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=gc.pruneExpire GIT_CONFIG_VALUE_0=never git gc',
    'git prune -n', 'git prune --dry-run',
    'git repack -A -d', 'git repack -d', 'git repack -a',
    'git repack -a -d -k', 'git repack -adk', 'git repack -a -d --keep-unreachable', 'git repack -a -d --cruft', 'git repack --cruft -d',
    'git repack -a -d --cruft --cruft-expiration=never',
    // 後の -n が勝つ形と、--end-of-options より前の -n。値が別の語にある --keep-pack の後の -k、打ち消しの後の指定し直し。
    'git reflog delete --no-dry-run -n HEAD@{1}', 'git reflog delete -n --end-of-options HEAD@{1}', 'git prune --no-dry-run -n',
    'git repack -a -d --keep-pack x.pack -k', 'git repack -a -d --no-cruft --cruft', 'git repack -a -d --no-keep-unreachable -k', 'git repack -A -d --unpack-unreachable=never',
    'git worktree prune', 'git remote prune origin', 'git fetch --prune', 'git push . X:main'];
  for (const command of normal) assert.equal(judge(command), null, command);
});

// 作業中の変更・未追跡のファイルごと worktree を消す git worktree remove の強制（-f・--force とその省略形、ロック中の -f -f・-ff）を、
// 旗の位置（パスの後ろ）・-C の前置き・cd の後ろ・bash -c・PowerShell でも止める。後の --no-force（省略形 --no-f から）で取り消した形、
// --・--end-of-options の後ろの -f（パス）、強制なしの remove、move -f・add -f（ファイルを失わない）は通す。
test('git worktree remove の強制を止め、強制しない remove と他の worktree の操作は通す', () => {
  const GIT = /破壊的なGit操作/;
  const destroy = ['git worktree remove --force ../w', 'git worktree remove -f ../w', 'git worktree remove -f -f ../w', 'git worktree remove -ff ../w',
    'git worktree remove --forc ../w', 'git worktree remove --f ../w', 'git worktree remove --force --force ../w', 'git worktree remove ../w -f',
    'git worktree remove --no-force --force ../w', 'git worktree remove -f --no-force -f ../w',
    'git -C x worktree remove -f ../w', 'cd x && git worktree remove -f ../w', 'bash -c "git worktree remove -f ../w"'];
  for (const command of destroy) assert.match(judge(command) ?? '', GIT, command);
  assert.match(judge('git worktree remove --force ../w', { shell: 'powershell' }) ?? '', GIT, 'powershell: git worktree remove --force ../w');
  const normal = ['git worktree remove ../w', 'git worktree remove --force --no-force ../w', 'git worktree remove -f --no-f ../w',
    'git worktree remove -- -f', 'git worktree remove --end-of-options -f',
    'git worktree move ../w ../v', 'git worktree move -f ../w ../v', 'git worktree move --force ../w ../v',
    'git worktree prune', 'git worktree add -f ../w main', 'git worktree add -b x ../w', 'git worktree lock ../w', 'git worktree unlock ../w'];
  for (const command of normal) assert.equal(judge(command), null, command);
});

// ORM・フレームワークで DB 全体を消す・空にする・全部の移行を戻すコマンドは、名前・接続先を問わず止める（dropdb と同じ考え方。試験用の名前の例外は作らない）。
// 移行の適用・seed・生成・差分の適用、使い方の表示、入れるだけの形、文言の中の語は通す。
test('ORM・フレームワークの DB の作り直しを包み方・接続先を問わず止め、移行の適用と文言は通す', () => {
  const DATABASE_RESET = /全体を消す・空にする・すべての移行を戻す[\s\S]*移行の適用[\s\S]*seed で用意/;
  const reset = [
    // Prisma と包み方（npx・pnpm・pnpm exec・yarn・bunx・npm exec … --・版付き・旗の値・dotenv・同じ行の試験用の接続先）。
    'npx prisma migrate reset', 'npx prisma migrate reset --force', 'npx prisma db push --force-reset', 'prisma migrate reset -f',
    'pnpm prisma migrate reset', 'pnpm exec prisma migrate reset --force', 'pnpm dlx prisma migrate reset', 'yarn prisma migrate reset', 'bunx prisma migrate reset',
    'npm exec prisma -- migrate reset', 'npx -y prisma@5 migrate reset', 'npx prisma --schema prisma/schema.prisma migrate reset --force',
    'npx dotenv -e .env.test -- prisma migrate reset --force', 'cross-env NODE_ENV=test prisma migrate reset',
    'DATABASE_URL=postgres://localhost/app_test npx prisma migrate reset --force',
    // Rails（rails・rake・bin/rails・bundle exec）。複数の DB の名前を付けた形も同じ。
    'rails db:drop', 'rails db:drop:all', 'bin/rails db:reset', 'RAILS_ENV=test rails db:reset', 'rake db:purge', 'rake db:purge:all', 'bundle exec rake db:drop',
    'bundle exec rails db:migrate:reset', 'bin/rails db:schema:load', 'rails db:structure:load', 'rails db:setup', 'rails db:truncate_all', 'rails db:seed:replant',
    'bin/rails db:drop db:create db:migrate', 'bin/rails db:drop:primary', 'npx dotenv -e .env.test -- rails db:drop',
    // .NET（dotnet ef・dotnet-ef）。
    'dotnet ef database drop', 'dotnet ef database drop --force', 'dotnet-ef database drop -f', 'dotnet ef database update 0',
    // Django（manage.py・python -m django・django-admin・uv run）。
    'python manage.py flush', 'python3 manage.py flush --noinput', 'py manage.py flush', './manage.py flush', 'python -m django flush', 'uv run python manage.py flush',
    'pipenv run python manage.py flush', 'django-admin flush', 'python manage.py reset_db', 'python manage.py migrate app zero',
    // TypeORM・Sequelize・Knex・Alembic・Flask-Migrate・Supabase・Laravel・Ecto。
    'npx typeorm schema:drop', 'npx typeorm-ts-node-commonjs schema:drop -d src/data-source.ts', 'npx sequelize db:drop', 'npx sequelize-cli db:migrate:undo:all',
    'npx knex migrate:rollback --all', 'alembic downgrade base', 'uv run alembic downgrade base', 'python -m alembic downgrade base', 'flask db downgrade base', 'python -m flask db downgrade base',
    'npx supabase db reset', 'supabase db reset --linked', 'php artisan migrate:fresh', 'php artisan migrate:fresh --seed', 'php artisan migrate:reset', 'php artisan migrate:refresh', './artisan db:wipe',
    'mix ecto.drop', 'mix ecto.reset', 'mix ecto.rollback --all',
    // 入れ子のシェル・コンテナの中。
    'bash -c "npx prisma migrate reset --force"', 'docker compose exec web python manage.py flush', 'docker exec app php artisan migrate:fresh'];
  for (const shell of ['bash', 'powershell']) {
    for (const command of reset) assert.match(judge(command, { shell }) ?? '', DATABASE_RESET, `${shell}: ${command}`);
    // 引数の中の名前から後ろを読む形（dotenv の後ろ）でも、すべての形が止まる（作り直しの語の一覧 RESET_WORDS の漏れを見る）。
    for (const command of reset) assert.match(judge(`npx dotenv -e .env.test -- ${command}`, { shell }) ?? '', DATABASE_RESET, `${shell}: npx dotenv -e .env.test -- ${command}`);
  }
  // PowerShell で接続先を同じ行に代入した形。
  for (const command of ["$env:DATABASE_URL='postgres://localhost/app_test'; npx prisma migrate reset --force", '$env:RAILS_ENV="test"; rails db:reset']) {
    assert.match(judge(command, { shell: 'powershell' }) ?? '', DATABASE_RESET, `powershell: ${command}`);
  }
  // 移行の適用・生成・差分の適用・seed、使い方の表示、入れるだけの形、文言の中の語は通す。
  const passing = ['npx prisma generate', 'npx prisma migrate deploy', 'npx prisma migrate dev', 'npx prisma migrate dev --name init', 'npx prisma migrate status',
    'npx prisma db push', 'npx prisma db push --accept-data-loss', 'npx prisma db seed', 'npx prisma migrate reset --help', 'npx prisma migrate reset -h',
    'npx drizzle-kit drop', 'npx drizzle-kit push --force',
    'rails db:migrate', 'bin/rails db:prepare', 'rails db:test:prepare', 'rails db:create', 'rails db:seed', 'bundle exec rake db:migrate', 'rake -T db', 'rake -D db:drop',
    'python manage.py migrate', 'python manage.py test', 'pipenv run python manage.py test', 'python manage.py help flush', 'python manage.py migrate app 0003',
    'dotnet ef database update', 'dotnet ef database update AddOrders', 'dotnet ef database drop --help', 'dotnet ef migrations add Init',
    'npx typeorm migration:run', 'npx sequelize-cli db:migrate', 'npx knex migrate:rollback', 'npx knex migrate:latest', 'alembic upgrade head', 'alembic downgrade -1',
    'flask db upgrade', 'npx supabase db push', 'php artisan migrate', 'php artisan migrate:status', 'php artisan help migrate:fresh', 'docker exec app php artisan help migrate:fresh',
    'mix ecto.migrate', 'mix ecto.rollback', 'mix help ecto.drop',
    'npm i -D prisma typeorm sequelize-cli', 'npm i -D knex', 'pip install django alembic flask-migrate',
    'git commit -m "fix: migrate reset の代わりに migrate deploy を使う"', 'grep -rn db:drop .', 'echo "rails db:drop"', 'rg "manage.py flush" docs'];
  for (const shell of ['bash', 'powershell']) {
    for (const command of passing) assert.equal(judge(command, { shell }), null, `${shell}: ${command}`);
  }
  // 既存の DB の削除は今までどおり databaseDrop の理由で止まる。
  for (const command of ['dropdb budget_entry', 'mysqladmin -f drop x']) assert.match(judge(command) ?? '', /データベースの削除（dropdb・mysqladmin drop）/, command);
  // 道具の名前で包んでも、ほかの規則の拾い方と理由は変わらない（名前を RULED に足すと入れ子の段を使い、奥の dropdb・pkill に届かなくなっていた）。
  assert.match(judge('npx dotenv -- rails mix flask dropdb x') ?? '', /データベースの削除（dropdb・mysqladmin drop）/);
  assert.match(judge('npx dotenv -- rails mix flask pkill node') ?? '', SERVER_STOP);
  assert.match(judge('dotnet ef database drop database') ?? '', /データの削除（DROP/);
});

// 引数の中の道具の名前ごとに後ろを分解し直すと、名前を並べた長い入力で 2 乗の時間がかかり、hook の時間切れ（10 秒）に届いていた。
// 作り直しの語が後ろに無い名前は分解しない。分解し直す回数には上限があり、超えたら止める側に倒す。
test('速さ: 道具の名前を並べた長い入力も 2 秒未満で判定し、後ろの作り直しは止める', (t) => {
  const DATABASE_RESET = /全体を消す・空にする・すべての移行を戻す/;
  const cases = [
    ['ls ' + 'python '.repeat(3000), null], ['npx dotenv -- ' + 'rails '.repeat(3000), null], ['bash -c "' + 'npx rails '.repeat(3000) + '"', null],
    // 作り直しの語が後ろにある形（最後の名前で作り直しになる形と、名前の数が上限を超えた形）は止める。
    ['ls ' + 'python '.repeat(3000) + 'manage.py flush', DATABASE_RESET], ['npx dotenv -- ' + 'rails '.repeat(3000) + 'db:drop', DATABASE_RESET],
    ['ls ' + 'prisma '.repeat(3000) + 'flush', DATABASE_RESET]];
  for (const shell of ['bash', 'powershell']) {
    for (const [input, expected] of cases) {
      const started = performance.now();
      const result = judge(input, { shell });
      const elapsed = performance.now() - started;
      t.diagnostic(`${shell} ${input.slice(0, 24)}…: ${Math.round(elapsed)}ms`);
      assert.ok(elapsed < 2000, `${shell} ${input.slice(0, 24)}…: ${Math.round(elapsed)}ms`);
      if (expected) assert.match(result ?? '', expected, `${shell} ${input.slice(0, 24)}…`);
      else assert.equal(result, null, `${shell} ${input.slice(0, 24)}…`);
    }
  }
  // 上限までの名前は 1 つずつ判定する（後ろが作り直しでなければ通す）。
  assert.equal(judge('npx dotenv -- rails prisma knex --help db:drop'), null);
  assert.equal(judge('ls prisma prisma prisma flush'), null);
});

// sudo -R / … の / をプログラムと読み、名前が空でコマンドが消えると、本番の配備・rm -rf・無人起動の deny がすべて抜けていた。
const SUDO_ROOT_DEPLOY = 'databricks bundle deploy -t prod --profile PROD';
const SUDO_ROOT_FORMS = [`sudo -R / ${SUDO_ROOT_DEPLOY}`, `sudo --chroot / ${SUDO_ROOT_DEPLOY}`, `sudo -nR / ${SUDO_ROOT_DEPLOY}`, `sudo -R / -- ${SUDO_ROOT_DEPLOY}`, `sudo -R /mnt/ ${SUDO_ROOT_DEPLOY}`];

test('sudo -R・--chroot の後ろの本番の配備と rm -rf を、bash・PowerShell・cmd で止め、配備を直接の 1 件として読む', () => {
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const text of [...SUDO_ROOT_FORMS, 'sudo -R / rm -rf tools']) assert.notEqual(judge(text, { shell }), null, `${shell}: ${text}`);
    for (const text of SUDO_ROOT_FORMS) {
      const { direct } = deploymentIntents(text, { shell });
      assert.equal(direct.length, 1, `${shell}: ${text}`);
      assert.equal(direct[0].target, 'prod', `${shell}: ${text}`);
    }
  }
});

test('無人の drive では sudo -R / の後ろの gh pr merge・git push --force を止める', () => {
  for (const text of ['sudo -R / gh pr merge 1', 'sudo --chroot / gh pr merge 1', 'sudo -R / git push origin main']) {
    assert.match(judge(text, { unattendedDeny: UNATTENDED_DENY_DEFAULT }) ?? '', /無人の drive/, text);
  }
  // 強制 push は無人でなくても破壊的な Git 操作として止まる（理由はそちらが先）。
  assert.notEqual(judge('sudo -R / git push --force origin main', { unattendedDeny: UNATTENDED_DENY_DEFAULT }), null);
  assert.notEqual(judge('sudo -R / git push --force origin main'), null);
});

test('表に無い旗の後ろの / を捨てて読んだ rm -rf は止め、読むだけのコマンドと sudo -k・-v・-l は止めない', () => {
  for (const text of ['sudo --unknown / rm -rf tools', 'nice --adjustment=5 / rm -rf tools']) assert.notEqual(judge(text), null, text);
  for (const text of ['sudo -R / ls src', 'sudo -k', 'sudo -v', 'sudo -l']) assert.equal(judge(text), null, text);
  // 値を取るか分からない旗の印は今までどおり。
  assert.equal(parseCommands('sudo --new-flag x gh pr list')[0].prefixSuspect, true);
  assert.match(judge('sudo --new-flag x gh pr list', { unattendedDeny: UNATTENDED_DENY_DEFAULT }) ?? '', /無人の drive/);
});

test('ランナーの後ろの nsenter -rmnt・-wmnt、名前の空な語、yarn・pnpm の位置の前置きの後ろの gh を、無人の drive で止める', () => {
  // runsAt が値が任意の旗（nsenter -r・-w）を知らず、-rmnt の末尾の t を値を取る旗と読んで gh を読み飛ばしていた。
  for (const text of ['pnpm exec nsenter -rmnt gh pr merge 1', 'npm exec nsenter -rmnt gh pr merge 1', 'pnpm exec nsenter -wmnt gh pr merge 1',
    // 分解と同じく、前置きの後ろの名前の空な語（/）を旗の値として捨てて読む。
    'pnpm exec sudo --unknown / gh pr merge 1', 'yarn sudo --unknown / gh pr merge 1',
    // yarn・pnpm のサブコマンドの位置に書いた前置きはその前置きとしてたどる。
    'yarn nsenter -rmnt gh pr merge 1', 'pnpm nsenter -rmnt gh pr merge 1']) {
    assert.match(judge(text, { unattendedDeny: UNATTENDED_DENY_DEFAULT }) ?? '', /無人の drive/, text);
  }
  // 止めすぎない: 入れる名前・読むだけのコマンドは今までどおり。
  for (const text of ['yarn add gh', 'yarn install gh', 'pnpm exec sudo -R / ls src']) assert.equal(judge(text, { unattendedDeny: UNATTENDED_DENY_DEFAULT }), null, text);
});

// PowerShell ではパイプの入力が Set-Location の -Path・-LiteralPath に束縛されて場所が動く（'apps/x' | Set-Location、Get-Item apps/x | Set-Location）。
// locator は引数だけを読み、行き先の無い Set-Location として元の場所だけで判定していたので、移った先の本番配備を通していた。
test('パイプの入力で移る Set-Location の後の npm run deploy を、移った先の本番配備として止める', async (t) => {
  // 逆向き（最上位は無害、apps/x が本番配備）。作業フォルダーは最上位。
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  const options = { cwd: reversed.root, readScripts: reversed.readScripts, isDirectory: reversed.isDirectory, shell: 'powershell' };
  for (const command of ["'apps/x' | Set-Location; npm run deploy", 'Get-Item apps/x | Set-Location; npm run deploy', "'apps/x' | Push-Location; npm run deploy",
    "'apps/x' | sl; npm run deploy", "'apps/x' | cd; npm run deploy", "'apps\\x' | Set-Location -PassThru; npm run deploy", "'apps/x','apps' | Set-Location; npm run deploy",
    'gi -LiteralPath:apps/x | chdir; npm run deploy']) {
    assertDeployDenied(command, options);
  }
  // 最上位が本番配備、作業フォルダーが apps/x（無害）: パイプの入力で最上位へ戻った後の deploy を止める。
  const forward = await cdProject(t);
  const cwd = join(forward.root, 'apps', 'x');
  for (const command of ["'..\\..' | Set-Location; npm run deploy", "'../..' | Push-Location; npm run deploy", 'Resolve-Path ..\\.. | Set-Location; npm run deploy']) {
    assertDeployDenied(command, { cwd, readScripts: forward.readScripts, isDirectory: forward.isDirectory, shell: 'powershell' });
  }
});

test('bash・cmd のパイプの後ろの cd は場所を動かさず、元の場所の無害な deploy を通す', async (t) => {
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  const options = shell => ({ cwd: reversed.root, readScripts: reversed.readScripts, isDirectory: reversed.isDirectory, shell });
  assertDeployAllowed('echo apps/x | cd; npm run deploy', options('bash'));
  assertDeployAllowed('echo apps\\x | cd & npm run deploy', options('cmd'));
  // 引数に行き先がある Set-Location はパイプの入力を使わない（無害な最上位へ移る）。
  assertDeployAllowed(`'apps/x' | Set-Location ${reversed.root}; npm run deploy`, options('powershell'));
});

test('パイプの入力で移る Set-Location を 300 段並べても 2 秒未満で返り、後ろの npm run deploy を止める', async (t) => {
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  const command = Array.from({ length: 300 }, (_, index) => `'d${index}' | Set-Location; `).join('') + 'npm run deploy';
  const options = { cwd: reversed.root, readScripts: reversed.readScripts, isDirectory: reversed.isDirectory, shell: 'powershell' };
  for (const [name, call] of [['commandViolation', () => commandViolation(command, options)], ['deploymentIntents', () => deploymentIntents(command, options)],
    ['scriptsMentionDatabricks', () => scriptsMentionDatabricks(command, options)]]) {
    const started = performance.now();
    const result = call();
    const elapsed = performance.now() - started;
    t.diagnostic(`powershell ${name} ${command.length} 文字: ${Math.round(elapsed)}ms`);
    assert.ok(elapsed < 2000, `${name}: ${Math.round(elapsed)}ms`);
    // 段ごとに移った場所と元の場所の和で候補が上限を超え、場所の候補が多すぎるとしてスクリプトの実行を止める。
    if (name === 'commandViolation') assert.match(result ?? '', /package\.json のスクリプト「deploy」の中身で判定しました。場所の候補/, command.slice(-60));
  }
});

// cmd は語の先頭の @（エコーを止める印。連続も、@ だけの語も）を外して実行する（2026-11-08 手元の cmd で観測）。
test('cmd の先頭の @ を付けた npm run deploy と、@ を付けた cd の後の npm run deploy を止める', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const top = { cwd: root, readScripts, isDirectory, shell: 'cmd' }, below = { ...top, cwd: join(root, 'apps', 'x') };
  for (const command of ['@npm run deploy', '@@npm run deploy', '@ npm run deploy', 'echo y & @npm run deploy', '(@npm run deploy)']) assertDeployDenied(command, top);
  for (const command of ['@cd ..\\.. & npm run deploy', '@cd..\\.. & npm run deploy', '@chdir ..\\.. & npm run deploy', '@pushd ..\\.. & npm run deploy',
    '@@cd ..\\.. & npm run deploy', 'echo y & @cd ..\\.. & npm run deploy', '@cd.. & @cd.. & npm run deploy']) {
    assertDeployDenied(command, below);
  }
  // ^@cd は実行されない（元の最上位に留まる）ので、最上位の本番の deploy を止める。
  assertDeployDenied('^@cd apps\\x & npm run deploy', top);
  // 逆向き（最上位は無害、apps/x が本番配備）: @cd で apps\x へ移った後の deploy も止める。
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  const reverse = { cwd: reversed.root, readScripts: reversed.readScripts, isDirectory, shell: 'cmd' };
  for (const command of ['@cd apps\\x & npm run deploy', '@cd/d apps\\x & npm run deploy', '@@cd apps\\x & npm run deploy']) assertDeployDenied(command, reverse);
  // 止めすぎない: @cd で無害な apps\x へ移った後の deploy は通す。
  assertDeployAllowed('@cd apps\\x & npm run deploy', top);
});

test('cmd の @databricks の直接の配備を読み、@databricks の削除を止める（cmd /c @… も）', () => {
  for (const command of ['@databricks bundle deploy -t prod', '@@databricks bundle deploy -t prod', 'echo y & @databricks bundle deploy -t prod']) {
    assert.deepEqual(deploymentIntents(command, { shell: 'cmd' }), { direct: [{ action: 'deploy', target: 'prod', profile: null, vars: [] }], wrapped: false }, command);
    assert.ok(commandViolation(command, { shell: 'cmd' }), command);
  }
  for (const command of ['@databricks workspace delete -r /Shared/x', '@databricks clusters delete abc', '@@databricks clusters delete abc', 'echo y & @databricks workspace delete -r /Shared/x']) {
    assert.ok(commandViolation(command, { shell: 'cmd' }), `cmd: ${command}`);
  }
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of ['cmd /c @databricks workspace delete -r /Shared/x', 'cmd /c @databricks clusters delete abc', 'cmd /c "@databricks clusters delete abc"']) {
      assert.ok(commandViolation(command, { shell }), `${shell}: ${command}`);
    }
  }
});

// PowerShell の代入の右側の呼出し演算子（$x = & "cd.."・[void](& "cd..")）は親へ移る（Windows PowerShell 5.1 で観測）。
test('PowerShell の代入の右側の & "cd.." の後の npm run deploy を移った先で判定する', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const below = { cwd: join(root, 'apps', 'x'), readScripts, isDirectory, shell: 'powershell' };
  for (const form of ['$x = & "cd.."; $y = & "cd.."', "$x = & 'cd..'; $y = & 'cd..'", '$x=& "cd.."; $y=& "cd.."', '[string]$x = & "cd.."; [string]$y = & "cd.."',
    '$x += & "cd.."; $y += & "cd.."', '[void](& "cd.."); [void](& "cd..")']) {
    assertDeployDenied(`${form}; npm run deploy`, below);
  }
  // 止めすぎない: 逆向き（最上位は無害、apps/x が本番配備）で、apps/x から最上位へ移った後の deploy は通す（文字列と読んで止めない）。
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  assertDeployAllowed('$x = & "cd.."; $y = & "cd.."; npm run deploy', { cwd: join(reversed.root, 'apps', 'x'), readScripts: reversed.readScripts, isDirectory, shell: 'powershell' });
  // 代入の右側の文字列（$x = "cd.."）は移らないので、apps/x の本番の deploy を止める（今までどおり）。
  assertDeployDenied('$x = "cd.."; $y = "cd.."; npm run deploy', { cwd: join(reversed.root, 'apps', 'x'), readScripts: reversed.readScripts, isDirectory, shell: 'powershell' });
});

// 代入でない = の後ろの & はバックグラウンドジョブの印（echo a= &）、a=. はコマンド名で、後ろの "cd.." は文字列を出すだけ（移らない）。
test('代入でない = の後ろの & "cd.."・. "cd.." では移らないとして、元の場所の本番の npm run deploy を止める', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const top = { cwd: root, readScripts, isDirectory, shell: 'powershell' };
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  const reverse = { cwd: join(reversed.root, 'apps', 'x'), readScripts: reversed.readScripts, isDirectory, shell: 'powershell' };
  for (const form of ['echo a= & "cd.."; ', 'Write-Output a=& "cd.."; ', 'git config x= & "cd.."; git config x= & "cd.."; ', 'echo -a= & "cd.."; ',
    'a=& "cd.."; a=& "cd.."; ', 'a=. "cd.."; a=. "cd.."; ', 'echo a=. "cd.."; echo a=. "cd.."; ', 'echo $x= & "cd.."; echo $y= & "cd.."; ']) {
    assertDeployDenied(`${form}npm run deploy`, top);
    assertDeployDenied(`${form}npm run deploy`, reverse);
  }
  // 代入の文の右辺（$x=. "cd.."・${x} = & "cd.."・$x ??= & "cd.."）は今までどおり移った先で判定する。
  for (const form of ['$x=. "cd.."; $y=. "cd.."; ', '${x} = & "cd.."; ${y} = & "cd.."; ', '$x ??= & "cd.."; $y ??= & "cd.."; ', '$a = $b = & "cd.."; $c = & "cd.."; ']) {
    assertDeployAllowed(`${form}npm run deploy`, reverse);
  }
});

// cmd の @"npm"（引用符で囲んだプログラム名の前の @）を here-string の開始と読まず、@ を外して "npm" として読む。
test('cmd の @"npm" run deploy・@"databricks" の削除を止める（bash・PowerShell からの cmd /c も）', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const top = { cwd: root, readScripts, isDirectory, shell: 'cmd' };
  for (const command of ['@"npm" run deploy', 'echo y & @"npm" run deploy', '@@"npm" run deploy']) assertDeployDenied(command, top);
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  assertDeployDenied('@"npm" run deploy', { cwd: join(reversed.root, 'apps', 'x'), readScripts: reversed.readScripts, isDirectory, shell: 'cmd' });
  for (const command of ['@"databricks" workspace delete -r /x', 'echo y & @"databricks" workspace delete -r /x', '@"databricks" clusters delete abc']) {
    assert.ok(commandViolation(command, { shell: 'cmd' }), `cmd: ${command}`);
  }
  assert.ok(commandViolation('cmd /c @"databricks" workspace delete -r /x', { shell: 'cmd' }), 'cmd: cmd /c @"databricks"');
  for (const shell of ['bash', 'powershell']) assert.ok(commandViolation(`cmd /c '@"databricks" workspace delete -r /x'`, { shell }), `${shell}: cmd /c '@"databricks"'`);
  assertDeployDenied(`cmd /c '@"npm" run deploy'`, { ...top, shell: 'bash' });
});

// 外部プログラムの前置き（env・nohup・timeout・sudo・exec など）の後ろの cd は外部コマンドとして探され、場所を動かさない
// （Git Bash の env cd apps/x は「'cd': No such file or directory」）。PowerShell の Start-Job・Start-ThreadJob の { } の中の Set-Location も外を動かさない。
// 今までは移ったと読み、最上位の本番配備を通し、逆向きの案件では止めすぎていた。
const OUT_OF_SHELL_CD = ['env', 'nohup', 'timeout 5', 'sudo', 'nice', 'setsid', 'stdbuf -o0', 'doas', 'exec'];
test('外部プログラムの前置きの後ろの cd では場所が動かず、最上位の本番の npm run deploy を止める', async (t) => {
  const { root, readScripts, isDirectory } = await cdProject(t);
  const options = { cwd: root, readScripts, isDirectory, shell: 'bash' };
  for (const prefix of OUT_OF_SHELL_CD) assertDeployDenied(`${prefix} cd apps/x; npm run deploy`, options);
  assertDeployDenied('env cd apps/x && npm run deploy', options);
});

test('逆向きの案件では外部プログラムの前置きの後ろの cd の後の無害な deploy を止めず、builtin・command・time の cd は今までどおり移ると読む', async (t) => {
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  const options = { cwd: reversed.root, readScripts: reversed.readScripts, isDirectory: reversed.isDirectory, shell: 'bash' };
  for (const prefix of OUT_OF_SHELL_CD) assertDeployAllowed(`${prefix} cd apps/x; npm run deploy`, options);
  assertDeployAllowed('env cd apps/x && npm run deploy', options);
  // シェルの中で実行する前置きの cd は移る: 前向きの案件では apps/x の無害な deploy を通し、逆向きでは apps/x の本番配備を止める。
  const forward = await cdProject(t);
  for (const prefix of ['builtin', 'command', 'time']) {
    assertDeployAllowed(`${prefix} cd apps/x; npm run deploy`, { cwd: forward.root, readScripts: forward.readScripts, isDirectory: forward.isDirectory, shell: 'bash' });
    assertDeployDenied(`${prefix} cd apps/x; npm run deploy`, options);
  }
});

test('Start-Job・Start-ThreadJob・sajb の { } の中の Set-Location は外を動かさず、ローカルの Invoke-Command・& { } は今までどおり外を動かす', async (t) => {
  const forward = await cdProject(t);
  const top = { cwd: forward.root, readScripts: forward.readScripts, isDirectory: forward.isDirectory, shell: 'powershell' };
  for (const runner of ['Start-Job', 'Start-ThreadJob', 'sajb', 'Start-Job -ScriptBlock', '1 | ForEach-Object -Parallel', '1 | % -Pa', 'Invoke-Command -ComputerName srv', 'icm -Session $s', 'Invoke-Command -AsJob']) {
    assertDeployDenied(`${runner} { Set-Location apps\\x }; npm run deploy`, top);
  }
  // ローカルの Invoke-Command（旗無し・-ScriptBlock）・& { }・. { } は外を動かす（apps/x の無害な deploy）。曖昧な旗（-C・-Se）は遠隔と読まない。
  for (const runner of ['Invoke-Command', 'Invoke-Command -ScriptBlock', 'Invoke-Command -C srv', 'Invoke-Command -Se $s', '&', '.', 'ForEach-Object -P']) {
    assertDeployAllowed(`${runner} { Set-Location apps\\x }; npm run deploy`, top);
  }
  const reversed = await cdProject(t, { 'package.json': harmlessScripts, 'apps/x/package.json': traversalScripts['package.json'] });
  const back = { cwd: reversed.root, readScripts: reversed.readScripts, isDirectory: reversed.isDirectory, shell: 'powershell' };
  for (const runner of ['Start-Job', 'Start-ThreadJob', 'sajb', 'Invoke-Command -ComputerName srv']) assertDeployAllowed(`${runner} { Set-Location apps\\x }; npm run deploy`, back);
  for (const runner of ['Invoke-Command', '&']) assertDeployDenied(`${runner} { Set-Location apps\\x }; npm run deploy`, back);
});

test('Start-Job の { } の中の配備は、親の場所と中の Set-Location・-WorkingDirectory で判定する', async (t) => {
  const forward = await cdProject(t);
  const below = { cwd: join(forward.root, 'apps', 'x'), readScripts: forward.readScripts, isDirectory: forward.isDirectory, shell: 'powershell' };
  const top = { ...below, cwd: forward.root };
  assertDeployDenied('Start-Job { Set-Location ..\\..; npm run deploy }', below);
  assertDeployDenied('Start-Job { npm run deploy }', top);
  assertDeployDenied('Start-Job { npm run deploy } -WorkingDirectory ..\\..', below);
  assertDeployAllowed('Start-Job { npm run deploy } -WorkingDirectory apps\\x', top);
  assertDeployAllowed('Start-Job { npm run deploy }', below);
});

// Start-Job・Start-ThreadJob の -InitializationScript と ScriptBlock は同じ runspace で走り、場所を共有する
// （Windows PowerShell 5.1 の `Start-Job -InitializationScript { Set-Location C:/Windows/System32 } -ScriptBlock { (Get-Location).Path }` は System32）。
// InitializationScript は書いた順に関係なく先に走る（Start-Job では 2 番目の位置引数も InitializationScript）。
test('Start-Job・Start-ThreadJob の -InitializationScript の Set-Location は ScriptBlock の配備の場所になり、後ろに書いても先に効く', async (t) => {
  const forward = await cdProject(t);
  const below = { cwd: join(forward.root, 'apps', 'x'), readScripts: forward.readScripts, isDirectory: forward.isDirectory, shell: 'powershell' };
  const root = forward.root;
  for (const runner of ['Start-Job', 'Start-ThreadJob']) {
    assertDeployDenied(`${runner} -InitializationScript { Set-Location '${root}' } -ScriptBlock { npm run deploy }`, below);
    assertDeployDenied(`${runner} -InitializationScript { Set-Location '${root}' } { npm run deploy }`, below);
    assertDeployDenied(`${runner} { npm run deploy } -InitializationScript { Set-Location '${root}' }`, below);
    assertDeployDenied(`${runner} -ScriptBlock { npm run deploy } -Init { Set-Location ..\\.. }`, below);
  }
  // Start-Job・sajb の 2 番目の位置引数は InitializationScript。
  assertDeployDenied(`Start-Job { npm run deploy } { Set-Location '${root}' }`, below);
  assertDeployDenied(`sajb -ScriptBlock { npm run deploy } { Set-Location ..\\.. }`, below);
  // InitializationScript の移動は ScriptBlock の中だけに効き、外の場所は動かさない（apps/x の無害な deploy は通す）。
  assertDeployAllowed(`Start-Job -InitializationScript { Set-Location '${root}' } -ScriptBlock { Get-Date }; npm run deploy`, below);
});

// Invoke-Command の遠隔の旗（-ConnectionUri・-Uri・-Cu・-VMId・-SSHConnection・-InDisconnectedSession）と、位置の ComputerName
// （最初の { } より前の語、-ScriptBlock を名前で渡した時の語）の { } の中の Set-Location は外を動かさない。同じ -Session の変数の { } は場所を共有する。
test('遠隔の旗・位置の ComputerName の Invoke-Command の Set-Location は外を動かさず、同じ -Session の { } は場所を共有する', async (t) => {
  const forward = await cdProject(t);
  const top = { cwd: forward.root, readScripts: forward.readScripts, isDirectory: forward.isDirectory, shell: 'powershell' };
  for (const runner of ['Invoke-Command -ConnectionUri http://x', 'Invoke-Command -Uri http://x', 'icm -Cu http://x', 'Invoke-Command -VMId 1', 'Invoke-Command -SSHConnection $c',
    'Invoke-Command -InDisconnectedSession -ComputerName s', 'Invoke-Command localhost', 'icm $s']) {
    assertDeployDenied(`${runner} { Set-Location apps\\x }; npm run deploy`, top);
  }
  assertDeployDenied('Invoke-Command -ScriptBlock { Set-Location apps\\x } localhost; npm run deploy', top);
  // ローカルの Invoke-Command（値を取る旗の値・スイッチの後ろの語は位置引数ではない）は今までどおり外を動かす。
  for (const text of ['Invoke-Command -ScriptBlock { Set-Location apps\\x } -ArgumentList a', 'Invoke-Command -NoNewScope { Set-Location apps\\x }', 'Invoke-Command -ArgumentList a { Set-Location apps\\x }']) {
    assertDeployAllowed(`${text}; npm run deploy`, top);
  }
  const below = { ...top, cwd: join(forward.root, 'apps', 'x') };
  for (const second of ['Invoke-Command -Session $s', 'icm -Session:$S', 'Invoke-Command $s']) {
    assertDeployDenied(`Invoke-Command -Session $s { Set-Location '${forward.root}' }; ${second} { npm run deploy }`, below);
  }
  // 別のセッションの { } は場所を共有しない。
  assertDeployAllowed(`Invoke-Command -Session $s { Set-Location '${forward.root}' }; Invoke-Command -Session $t { npm run deploy }`, below);
});

// git fetch・git pull で既存のローカルの枝・タグを強制で付け替える形（行き先がローカル（refs/remotes/ 以外。省略形は refs/heads/）の
// refspec に + か強制・-u・prune が付く形、強制と --tags の組）と、ローカルにしか無いタグを消す fetch の --prune-tags・-P、
// 全体の旗 -c の remote.<名前>.fetch・fetch.pruneTags を、-C の前置き・cd の後ろ・bash -c・PowerShell でも止める。
// 既定の refspec（+refs/heads/*:refs/remotes/origin/*）・refspec の無い fetch -f・fetch --prune・+ なしの X:main（git が拒む）・pull --ff-only は通す。
test('git fetch・pull の既存の枝・タグの強制の付け替えとタグの削除を止め、remote-tracking だけを動かす形は通す', () => {
  const GIT = /破壊的なGit操作/;
  const overwrite = ['git fetch origin +X:main', 'git fetch origin +refs/heads/x:refs/heads/main', 'git fetch -f origin X:main', 'git fetch --force origin X:main',
    'git fetch --forc origin X:main', 'git fetch --fo origin X:main', 'git fetch -fu origin X:main', 'git fetch --update-head-ok origin X:main',
    'git fetch -- origin +X:main', 'git fetch . +X:main', 'git fetch origin +X:origin/x', 'git fetch origin +X:refs/tags/v1', 'git fetch -f origin tag v1', 'git fetch -f --tags',
    'git fetch --prune --prune-tags origin', 'git fetch -p -P origin', 'git fetch -pP origin', 'git fetch --prune-tags origin', 'git fetch --prune- origin', 'git fetch -P origin',
    "git fetch --prune origin 'refs/tags/*:refs/tags/*'", "git fetch -p origin '+refs/heads/*:refs/heads/*'", "git fetch --refmap=+refs/heads/*:refs/heads/* origin x",
    "git -c remote.origin.fetch=+refs/heads/*:refs/heads/* fetch origin", 'git -c fetch.pruneTags=true fetch --prune',
    'git pull origin +X:main', 'git pull -f origin X:main'];
  // そのまま・-C の前置き・cd の後ろの 3 つの形。
  const wrapped = command => [command, command.replace(/^git /, 'git -C app '), `cd app && ${command}`];
  for (const shell of ['bash', 'powershell']) {
    for (const command of overwrite.flatMap(wrapped)) assert.match(judge(command, { shell }) ?? '', GIT, `${shell}: ${command}`);
  }
  for (const command of ['bash -c "git fetch origin +X:main"', 'bash -c "git fetch --prune --prune-tags origin"', 'bash -c "git pull -f origin X:main"']) {
    assert.match(judge(command) ?? '', GIT, command);
  }
  const normal = ['git fetch origin', 'git fetch', 'git fetch --prune', 'git fetch --all --prune', 'git fetch -f origin', 'git fetch --force', 'git fetch --tags',
    'git fetch origin X:main', 'git fetch origin main:main', "git fetch origin '+refs/heads/*:refs/remotes/origin/*'", 'git fetch origin +main:refs/remotes/origin/main',
    'git fetch origin +x', 'git fetch https://h/r.git main', 'git fetch git@h:o/r.git +main:refs/remotes/o/main', 'git fetch --depth 1 origin main',
    'git fetch --multiple origin upstream', 'git pull', 'git pull -f', 'git pull --ff-only', 'git pull --rebase', 'git push . X:main'];
  for (const shell of ['bash', 'powershell']) {
    for (const command of normal.flatMap(wrapped)) assert.equal(judge(command, { shell }), null, `${shell}: ${command}`);
  }
});

// PowerShell の配列の部分式 @( … ) は、中身を今のシェルで実行する（Windows PowerShell 5.1 で観測）。
// 今までは @(git を 1 語のプログラムと読み、中の強制 push・Databricks の削除・本番の deploy を判定していなかった。
test('PowerShell の @( … ) の中の強制 push を、会話と無人の既定の両方で git の理由で止める', () => {
  for (const command of ['@(git push --force)', '@(git push -f)', '$x = @(git push --force)', 'Write-Output @(git push --force)', '@(@(git push --force))', '@(1; git push --force)']) {
    assert.match(commandViolation(command, { shell: 'powershell' }) ?? '', /破壊的なGit操作/, `会話: ${command}`);
    assert.match(commandViolation(command, { shell: 'powershell', unattendedDeny: UNATTENDED_DENY_DEFAULT }) ?? '', /破壊的なGit操作/, `無人: ${command}`);
  }
});

test('PowerShell の @( … ) の中の Databricks の削除と、最上位が本番の npm run deploy を止める', async (t) => {
  for (const command of ['@(databricks clusters delete abc)', '$x = @(databricks clusters delete abc)']) {
    assert.match(commandViolation(command, { shell: 'powershell' }) ?? '', /Databricks上のリソース.*の削除/, command);
  }
  const { root, readScripts, isDirectory } = await cdProject(t);
  const top = { cwd: root, readScripts, isDirectory, shell: 'powershell' };
  for (const command of ['@(npm run deploy)', '$x = @(npm run deploy)', 'Write-Output @(npm run deploy)']) assertDeployDenied(command, top);
});

test('スプラット・引用の中の @( … )・値だけの配列・無害な @( … ) は止めない', () => {
  for (const command of ['git status @args', 'Get-ChildItem @splat', 'Write-Output "@(git push --force)"', "Write-Output '@(git push --force)'", '$a = @(1, 2, 3)', '$a = @()', '@(Get-ChildItem apps)']) {
    assert.equal(commandViolation(command, { shell: 'powershell' }), null, `会話: ${command}`);
    assert.equal(commandViolation(command, { shell: 'powershell', unattendedDeny: UNATTENDED_DENY_DEFAULT }), null, `無人: ${command}`);
  }
});

// Start-Process の -ArgumentList @('a','b') は ( … ) と同じグループの語として読む。判定は修正前と同じ。
test('Start-Process の -ArgumentList @( … ) の判定は修正前と同じ', () => {
  for (const command of ["Start-Process git -ArgumentList @('push','--force')", "Start-Process git -ArgumentList @('push', '--force')", "Start-Process git @('push','--force')"]) {
    assert.match(commandViolation(command, { shell: 'powershell' }) ?? '', /破壊的なGit操作/, command);
  }
  for (const command of ["Start-Process git -ArgumentList @('push', 'origin', 'main')", "Start-Process git -ArgumentList @('push'; 'origin')"]) {
    assert.equal(commandViolation(command, { shell: 'powershell' }), null, `会話: ${command}`);
    assert.ok(commandViolation(command, { shell: 'powershell', unattendedDeny: UNATTENDED_DENY_DEFAULT }), `無人: ${command}`);
  }
  assert.deepEqual(startProcessTarget(parseCommands("Start-Process git -ArgumentList @('push', 'origin', 'main')", { shell: 'powershell' }).find(each => each.program === 'start-process').args),
    ['git', 'push', 'origin', 'main']);
});

// 退行の試験: 引数の値を逃がし（`）を戻して読み直す時も、語の頭の @( … ) を ( … ) と同じグループの語にする。
// @('push'), "x`t--force" は実際には git push x --force（タブで分かれる）で、修正前は会話でも止めていた。
test('Start-Process の @( … ) と逃がしを含む引数の判定は、会話・無人とも修正前と同じ', () => {
  const DENY = true, ALLOW = false;
  const cases = [
    // [コマンド, 会話で止めるか, 無人の既定で止めるか]（修正前に観測した値）
    ['Start-Process git -ArgumentList @(\'push\'), "x`t--force"', DENY, DENY],
    ['Start-Process git -ArgumentList @(\'push\') "x`t--force"', DENY, DENY],
    ['Start-Process git -ArgumentList (\'push\'), "x`t--force"', DENY, DENY],
    ['Start-Process git -ArgumentList \'push\', "x`t--force"', DENY, DENY],
    ['Start-Process git -ArgumentList @(\'push\', "x`t--force")', DENY, DENY],
    ['Start-Process git -ArgumentList (\'push\', "x`t--force")', DENY, DENY],
    ["Start-Process git -ArgumentList ('push'),'--force'", DENY, DENY],
    ["Start-Process git -ArgumentList @('push'),'--force'", DENY, DENY],
    ["Start-Process git -ArgumentList @('push','--force')", DENY, DENY],
    ["Start-Process git -ArgumentList @('push', 'origin', 'main')", ALLOW, DENY],
    ["Start-Process git -ArgumentList @('push'; 'origin')", ALLOW, DENY],
    ["Start-Process git -ArgumentList @('push', '--force')", DENY, DENY],
    ['Start-Process git -ArgumentList @(\'push\', "--f`orce")', DENY, DENY],
    ['Start-Process git -ArgumentList @(\'push\'), "--force"', DENY, DENY],
    ["Start-Process git -ArgumentList @('push',$f)", ALLOW, DENY],
    ['Start-Process git -ArgumentList @(Get-Args)', ALLOW, ALLOW],
    ["Start-Process git -ArgumentList @('status')", ALLOW, ALLOW],
    ["Start-Process git @('push','--force')", DENY, DENY],
    ["Start-Process -FilePath git -ArgumentList @('-C', 'x,y push', '--force')", DENY, DENY],
    ['Start-Process git -ArgumentList @("push","--for`ce")', DENY, DENY],
    ['Start-Process git -ArgumentList @(\'push\') -Verb "x`ty"', ALLOW, DENY],
    ["Start-Process databricks -ArgumentList @('bundle','deploy','-t','prod')", DENY, DENY],
    ["Start-Process git -ArgumentList:@('push','--force')", DENY, DENY],
    ['Start-Process git -ArgumentList @()', ALLOW, ALLOW],
  ];
  for (const [command, chat, unattended] of cases) {
    assert.equal(Boolean(commandViolation(command, { shell: 'powershell' })), chat, `会話: ${command}`);
    assert.equal(Boolean(commandViolation(command, { shell: 'powershell', unattendedDeny: UNATTENDED_DENY_DEFAULT })), unattended, `無人: ${command}`);
  }
});

// git の下位コマンドの実行ファイルを直接呼ぶ形（git-filter-branch・git-update-ref・git-push など。Git for Windows の libexec/git-core を
// PATH に通すと動く）を、git <サブコマンド> と同じ規則（破壊的な Git 操作・hook の迂回・無人の deny）にかける。読み替えるのは、command-policy が
// 判定している git のサブコマンドの一覧だけ。git-lfs・git-crypt・git-flow などの別の道具は今のまま。
const GIT_DESTRUCTIVE = /破壊的なGit操作/;
const UNATTENDED_DRIVE = /無人の drive/;
const GIT_DASHED_DESTROY = ['git-filter-branch --tree-filter x HEAD', 'git-filter-repo --path x', 'git-update-ref -d refs/heads/x', 'git-push origin +main', 'git-push --force origin main',
  'git-reset --hard', 'git-clean -fdx', 'git-branch -D x', 'git-tag -d v1', 'git-reflog expire --expire=now --all', 'git-gc --prune=now', 'git-worktree remove --force ../w',
  'git-fetch origin +X:main', 'git-checkout -f', 'git-stash drop', 'git-push.exe --force', 'GIT-PUSH --force', '/usr/lib/git-core/git-push --force',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=gc.pruneExpire GIT_CONFIG_VALUE_0=now git-gc'];
const GIT_DASHED_WINDOWS_PATH = '"C:\\Program Files\\Git\\mingw64\\libexec\\git-core\\git-push.exe" --force origin main';

test('git の下位コマンドを直接呼ぶ破壊的な操作を、bash・PowerShell・cmd とパス・包んだ形で止める', () => {
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of GIT_DASHED_DESTROY.filter(text => shell === 'bash' || !text.startsWith('GIT_CONFIG_COUNT'))) assert.match(judge(command, { shell }) ?? '', GIT_DESTRUCTIVE, `${shell}: ${command}`);
  }
  assert.match(judge(GIT_DASHED_WINDOWS_PATH) ?? '', GIT_DESTRUCTIVE, `bash: ${GIT_DASHED_WINDOWS_PATH}`);
  assert.match(judge(GIT_DASHED_WINDOWS_PATH, { shell: 'cmd' }) ?? '', GIT_DESTRUCTIVE, `cmd: ${GIT_DASHED_WINDOWS_PATH}`);
  assert.match(judge(`& ${GIT_DASHED_WINDOWS_PATH}`, { shell: 'powershell' }) ?? '', GIT_DESTRUCTIVE, `powershell: & ${GIT_DASHED_WINDOWS_PATH}`);
  const wrapped = ['npx git-filter-branch --tree-filter x HEAD', 'npx dotenv -- git-update-ref -d refs/heads/x', 'bash -c "git-push origin +main"', 'xargs git-branch -D',
    'env git-tag -d v1', 'sudo git-reset --hard', 'PATH=/usr/lib/git-core:$PATH git-filter-branch --tree-filter x HEAD', 'cd app && git-update-ref -d refs/heads/x',
    'npx dotenv -e .env -- git-reflog expire --expire=now --all'];
  for (const command of wrapped) assert.match(judge(command) ?? '', GIT_DESTRUCTIVE, command);
  for (const command of ['pwsh -Command "git-push origin +main"', "Start-Process git-update-ref -ArgumentList '-d refs/heads/x'"]) {
    assert.match(judge(command, { shell: 'powershell' }) ?? '', GIT_DESTRUCTIVE, `powershell: ${command}`);
  }
  assert.match(judge('cmd /c git-push origin +main', { shell: 'cmd' }) ?? '', GIT_DESTRUCTIVE, 'cmd: cmd /c git-push origin +main');
  // 無人の drive では送信の別の道（git-push・git-send-pack・git-subtree push）も、前置き・ランナーの中でも止める。
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of ['git-push origin main', 'git-send-pack x', 'git-subtree push -P x', 'git-subtree -P x push']) {
      assert.match(judge(command, { shell, unattendedDeny: UNATTENDED_DENY_DEFAULT }) ?? '', UNATTENDED_DRIVE, `${shell}: ${command}`);
    }
  }
  for (const command of ['npx git-push origin main', 'npx dotenv -- git-push origin main', 'bash -c "git-send-pack x"', 'sudo git-push origin main']) {
    assert.match(judge(command, { unattendedDeny: UNATTENDED_DENY_DEFAULT }) ?? '', UNATTENDED_DRIVE, command);
  }
  // 先に見つけた git の下位コマンドの名前が、後ろの名前（前置き・ランナーが実行する gh）を隠さない（今までの判定を弱めない）。
  for (const command of ['python -m git-commit -m gh', 'python -m git-reset -m databricks']) {
    assert.match(judge(command, { unattendedDeny: UNATTENDED_DENY_DEFAULT }) ?? '', UNATTENDED_DRIVE, command);
  }
  // 配備の検出は git の下位コマンドの名前で後ろの databricks を隠さない。
  assert.equal(deploymentIntents('npx git-commit databricks bundle deploy -t prod').wrapped, true);
});

test('別の道具（git-lfs・git-crypt など）と、会話での普通の git の下位コマンドは止めない', () => {
  const tools = ['git-lfs push origin main', 'git-crypt unlock', 'git-flow init', 'git-secret reveal', 'git-credential-manager', 'git-lfs install', 'npx git-cz'];
  const normal = ['git-push origin main', 'git-commit -m x', 'git-log', 'git-status', 'git-branch -d x', 'git-tag v1', 'git-fetch origin', 'git-gc', 'git-stash list',
    'git-worktree remove ../w', 'git-config core.hooksPath', 'git-reset --soft HEAD~1'];
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of [...tools, ...normal]) assert.equal(judge(command, { shell }), null, `${shell}: ${command}`);
  }
  // 無人の drive でも、送信でない形と別の道具は止めない（git lfs push は今も判定していない。範囲外）。
  for (const command of [...tools, 'git-commit -m x', 'git-log', 'git-subtree add -P x']) assert.equal(judge(command, { unattendedDeny: UNATTENDED_DENY_DEFAULT }), null, command);
});

test('git の下位コマンドを直接呼ぶ hook の迂回を、包んだ形と package.json のスクリプトの中でも止める', async (t) => {
  const bypass = ['git-commit --no-verify -m x', 'git-commit -n -m x', 'git-push --no-verify', 'git-config core.hooksPath x', 'git-am -n patch.mbox'];
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of bypass) assert.match(judge(command, { shell }) ?? '', GIT_HOOKS, `${shell}: ${command}`);
  }
  for (const command of ['GIT_CONFIG_PARAMETERS="\'core.hooksPath=x\'" git-commit -m x', 'npx dotenv -- git-commit --no-verify -m x', 'sh -c "git-push --no-verify origin f"']) {
    assert.match(judge(command) ?? '', GIT_HOOKS, command);
  }
  assert.match(judge('$env:GIT_CONFIG_PARAMETERS="\'core.hooksPath=x\'"; git-commit -m x', { shell: 'powershell' }) ?? '', GIT_HOOKS);
  const { root, readScripts } = await scriptsProject(t, { 'package.json': { scripts: {
    nv: 'git-commit --no-verify -m x', nvn: 'git-commit -n -m x', pnv: 'git-push --no-verify', hp: 'git-config core.hooksPath x',
    nvenv: 'GIT_CONFIG_PARAMETERS="\'core.hooksPath=x\'" git-commit -m x', nvwrap: 'npx dotenv -- git-commit --no-verify -m x', nvnest: 'npm run nv',
    clean: 'git-clean -fdx', reset: 'git-reset --hard', commit: 'git-commit -m x', lfs: 'git-lfs push origin main' } } });
  const scripts = (text, options = {}) => commandViolation(text, { cwd: root, readScripts, ...options });
  for (const command of ['npm run nv', 'npm run nvn', 'pnpm pnv', 'yarn hp', 'bun run nvenv', 'npm run nvwrap', 'npm run nvnest']) assert.match(scripts(command) ?? '', GIT_HOOKS, command);
  assert.match(scripts('npm run nv', { shell: 'powershell' }) ?? '', GIT_HOOKS);
  // スクリプトの中では git と同じく hook の迂回だけを当てる（後片付けの clean・reset --hard と通常の commit は止めない）。
  for (const command of ['npm run clean', 'npm run reset', 'npm run commit', 'npm run lfs']) assert.equal(scripts(command), null, command);
  // 無人の drive では、スクリプトの中の git-push も止める。
  assert.match(scripts('npm run pnv', { unattendedDeny: UNATTENDED_DENY_DEFAULT }) ?? '', UNATTENDED_DRIVE);
});

// 読み替えの一覧（GIT_DASHED）の漏れ止め。既存の試験の止める git の例（全体の旗・前置きの無いもの）を git-<サブコマンド> に書き換えて、
// 同じ理由で止まることを確かめる。command-policy が git の規則で名前を挙げているサブコマンドは、どれもここに例が要る（規則を足したら例も足す）。
const GIT_STOPPED_EXAMPLES = [
  // hook の迂回
  'git commit --no-verify -m x', 'git commit -n -m x', 'git commit -anm x', 'git commit --no-veri -m x', 'git commit -m x --no-verify', 'git commit -vn -m x',
  'git merge --no-verify f', 'git pull --no-verify', 'git rebase --no-verify main', 'git am -n patch.mbox', 'git am --no-verify patch.mbox', 'git push --no-verify origin f',
  'git config core.hooksPath /dev/null', 'git config --local core.hooksPath /dev/null', 'git config --global core.hooksPath x', 'git config set core.hooksPath x',
  'git config --unset core.hooksPath', 'git config --unset-all core.hooksPath', 'git config --worktree core.hooksPath x',
  // push（0.9.0）
  'git push --force', 'git push origin +main', 'git push --forc origin main', 'git push --mirror=x', 'git push --delet origin feature', 'git push -d origin x', 'git push origin :x',
  'git push --force-with-lease=main:abc origin main',
  // branch・checkout・switch・worktree
  'git branch -D x', 'git branch -d -f x', 'git branch -df x', 'git branch --del --forc x', 'git branch --format -- -D x', 'git branch -M a main', 'git branch -f main HEAD~3',
  'git checkout -f', 'git checkout -B main X', 'git checkout -fb x', 'git checkout .', 'git checkout src/',
  'git switch -f x', 'git switch -C main X', 'git switch --discard-changes x', 'git switch --di x',
  'git worktree add -B main ../w X', 'git worktree remove --force ../w', 'git worktree remove -ff ../w',
  // 作業中の変更の破棄（0.9.0）
  'git restore .', 'git restore src/', 'git rm -r src', 'git rm -f x', 'git stash drop', 'git stash clear', 'git reset --hard', 'git reset --hard HEAD~1', 'git clean -fdx', 'git clean --force',
  // 参照・タグ・reflog・到達できない commit の削除
  'git update-ref -d refs/heads/x', 'git update-ref --stdin', 'git tag -d v1', 'git tag -f v1 X', 'git reflog expire --expire=now --all', 'git reflog drop --all',
  'git gc --prune=now', 'git prune', 'git repack -a -d', 'git repack -A -d --unpack-unreachable=now', 'git filter-repo --path x', 'git filter-branch --tree-filter x HEAD',
  // fetch・pull の強制の付け替え
  'git fetch origin +X:main', 'git fetch -f origin X:main', 'git fetch --prune --prune-tags origin', 'git fetch -P origin', 'git pull origin +X:main', 'git pull -f origin X:main'];
const GIT_UNATTENDED_EXAMPLES = ['git push origin main', 'git send-pack x', 'git subtree push -P x', 'git subtree -P x push'];
const toGitDashed = command => command.replace(/^git (\S+)/, 'git-$1');

test('既存の試験の止める git の例を git-<サブコマンド> に書き換えても、同じ理由で止まる', () => {
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of GIT_STOPPED_EXAMPLES) {
      const expected = judge(command, { shell });
      assert.notEqual(expected, null, `${shell}: ${command}`);
      assert.equal(judge(toGitDashed(command), { shell }), expected, `${shell}: ${toGitDashed(command)}`);
    }
    for (const command of GIT_UNATTENDED_EXAMPLES) {
      const options = { shell, unattendedDeny: UNATTENDED_DENY_DEFAULT };
      const expected = judge(command, options);
      assert.notEqual(expected, null, `${shell}: ${command}`);
      assert.equal(judge(toGitDashed(command), options), expected, `${shell}: ${toGitDashed(command)}`);
    }
  }
  // 規則で名前を挙げているサブコマンド（gitViolation・unattendedDenyViolation の sub === '…' と HOOK_SUBCOMMANDS）は、どれも上の例にある。
  const source = readFileSync(join(repo, 'tools', 'lib', 'command-policy.mjs'), 'utf8');
  const body = name => { const start = source.indexOf(`function ${name}(`); assert.ok(start >= 0, name); return source.slice(start, source.indexOf('\n}\n', start)); };
  const named = new Set([...`${body('gitViolation')}\n${body('unattendedDenyViolation')}`.matchAll(/sub === '([a-z-]+)'/g)].map(match => match[1]));
  for (const match of (source.match(/const HOOK_SUBCOMMANDS = new Set\(\[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([a-z-]+)'/g)) named.add(match[1]);
  assert.ok(named.size >= 20, [...named].join(' '));
  const covered = new Set([...GIT_STOPPED_EXAMPLES, ...GIT_UNATTENDED_EXAMPLES].map(command => command.split(' ')[1]));
  for (const sub of named) assert.ok(covered.has(sub), `例の無いサブコマンド: ${sub}`);
});

// 言語に依らない移行ツール（Flyway・Liquibase・goose・golang-migrate・sqlx・diesel・dbmate・Atlas と Maven・Gradle の形）の全消去も、
// ORM の作り直しと同じ理由で、名前・接続先を問わず止める。移行の適用・状態の表示・1 つ戻す形・使い方の表示・文言は通す。
const DATABASE_RESET_REASON = /全体を消す・空にする・すべての移行を戻す[\s\S]*flyway clean[\s\S]*移行の適用[\s\S]*seed で用意/;
const MIGRATION_RESETS = [
  // Flyway（旗の値・既定で無効の解除・複数のコマンド）と Liquibase。
  'flyway clean', 'flyway -url=jdbc:postgresql://localhost/app_test clean', 'flyway -cleanDisabled=false clean', 'flyway clean migrate', 'flyway.cmd clean',
  'liquibase dropAll', 'liquibase drop-all', 'liquibase --changelog-file=db.changelog.xml dropAll', 'liquibase DROPALL',
  // goose（全部戻す reset と、版 0 まで戻す down-to 0）。
  'goose reset', 'goose postgres "user=app dbname=app_test" reset', 'goose -dir db/migrations postgres "$DATABASE_URL" down-to 0',
  // golang-migrate（drop と -f、down -all・--all）。
  'migrate -path db/migrations -database "$DATABASE_URL" drop', 'migrate -database "$DATABASE_URL" drop -f', 'migrate -path m -database x down -all',
  'migrate -source file://m -database x down --all',
  // sqlx-cli（cargo sqlx も）と diesel。
  'sqlx database drop', 'sqlx database drop -y', 'sqlx database reset -y', 'cargo sqlx database reset', 'cargo sqlx database drop -y',
  'diesel database reset', 'diesel database drop', 'diesel migration redo --all', 'diesel migration revert --all', 'diesel migration revert -a',
  // dbmate と Atlas。
  'dbmate drop', 'dbmate -u "$DATABASE_URL" drop', 'atlas schema clean -u "$DATABASE_URL"', 'atlas schema clean --auto-approve -u x',
  // Maven・Gradle の形（ラッパー・プラグインの座標・タスクのパス）。
  'mvn flyway:clean', './mvnw flyway:clean', 'mvn -Dflyway.cleanDisabled=false flyway:clean', 'mvn liquibase:dropAll', 'mvn org.flywaydb:flyway-maven-plugin:10.0.0:clean',
  'mvn org.liquibase:liquibase-maven-plugin:4.29.0:dropAll', 'mvn clean flyway:clean flyway:migrate', 'mvn flyway:clean@local', 'mvn liquibase:dropAll@dev',
  'mvn org.flywaydb:flyway-maven-plugin:10.0.0:clean@local',
  // Gradle の除くタスクと同じ名前を別に実行する形・-x の値が別のタスクの形・大文字の -X。
  'gradle -x flywayClean flywayClean', './gradlew --exclude-task=flywayClean flywayClean', 'gradle -x build flywayClean', 'gradle build -X flywayClean', 'gradle flywayClean', './gradlew flywayClean', './gradlew :db:flywayClean', 'gradlew.bat flywayClean',
  // 前置き・ランナー・コンテナ・入れ子のシェルの中。
  'npx flyway clean', 'pnpm exec flyway clean', 'docker run --rm flyway/flyway -url=jdbc:postgresql://db/app clean', 'docker run --rm liquibase/liquibase dropAll',
  'go run github.com/pressly/goose/v3/cmd/goose@latest postgres x reset', 'go run -tags postgres github.com/golang-migrate/migrate/v4/cmd/migrate@latest -database x drop -f',
  'docker compose exec app ./gradlew flywayClean', 'bash -c "flyway clean"', 'bash -c "mvn flyway:clean"'];
const MIGRATION_PASSING = [
  // 移行の適用・状態の表示・作成・1 つ戻す形。
  'flyway migrate', 'flyway info', 'flyway -url=jdbc:postgresql://localhost/app_test migrate', 'flyway validate', 'liquibase update', 'liquibase status',
  'goose up', 'goose status', 'goose down', 'goose postgres "user=app dbname=app_test" up', 'goose down-to 20240101000000',
  'migrate -path m -database x up', 'migrate -database x down 1', 'migrate create -ext sql -dir db/migrations drop_users', 'npx prisma migrate dev --name drop',
  'sqlx migrate run', 'cargo sqlx migrate run', 'sqlx database create', 'sqlx database setup', 'diesel migration run', 'diesel migration redo', 'diesel migration revert', 'diesel setup',
  'dbmate up', 'dbmate down', 'dbmate migrate', 'atlas schema apply -u x', 'atlas schema inspect -u x',
  // Maven・Gradle の普段の形（clean はビルドの片付けで DB を消さない）と、flywayClean を除く -x。
  'mvn clean install', 'mvn flyway:migrate', './mvnw clean verify', 'gradle clean build', './gradlew flywayMigrate', 'gradle build -x flywayClean', './gradlew build --exclude-task flywayClean',
  // 使い方の表示、入れるだけの形、文言の中の語、ほかの clean・down。
  'flyway clean --help', 'flyway help clean', 'liquibase dropAll --help', 'goose -h', 'sqlx database drop --help', 'diesel database reset -h', 'mvn -h',
  'npm i -D node-flywaydb', 'go install github.com/pressly/goose/v3/cmd/goose@latest', 'cargo install sqlx-cli',
  'git commit -m "fix: flyway clean の代わりに flyway migrate を使う"', 'echo "goose reset"', 'grep -rn "flyway clean" docs', 'rg "liquibase dropAll" docs',
  'docker compose down', 'make clean', 'git clean -n'];

test('移行ツールの全消去を包み方・接続先を問わず止め、移行の適用・1 つ戻す形・文言は通す', () => {
  for (const shell of ['bash', 'powershell']) {
    for (const command of MIGRATION_RESETS) assert.match(judge(command, { shell }) ?? '', DATABASE_RESET_REASON, `${shell}: ${command}`);
    // 引数の中の名前から後ろを読む形（dotenv の後ろ）でも止まる（作り直しの語の一覧 RESET_WORDS の漏れを見る）。
    for (const command of MIGRATION_RESETS) assert.match(judge(`npx dotenv -e .env.test -- ${command}`, { shell }) ?? '', DATABASE_RESET_REASON, `${shell}: npx dotenv -e .env.test -- ${command}`);
    for (const command of MIGRATION_PASSING) assert.equal(judge(command, { shell }), null, `${shell}: ${command}`);
  }
  // 既存の DB の削除・データの削除・サーバーの停止の理由は、移行ツールの名前で包んでも変わらない。
  assert.match(judge('npx dotenv -- flyway goose migrate dropdb x') ?? '', /データベースの削除（dropdb・mysqladmin drop）/);
  assert.match(judge('npx dotenv -- mvn gradle dbmate pkill node') ?? '', SERVER_STOP);
});

// gh 経由でローカルの枝（とリモートのフォークの枝）を強制でリセットする gh pr checkout --force・gh repo sync --force も、
// git の強制 push・枝の上書きと同じ理由（REASON.git の「ブランチの上書き」）で止める。強制でない checkout・sync、ほかの gh、文言は通す。
const GH_FORCE_CHECKOUTS = [
  // gh pr checkout（短い旗・束・値を取る旗の後ろ・URL・-R）と既定の別名 co。
  'gh pr checkout 12 --force', 'gh pr checkout 12 -f', 'gh pr checkout -f 12', 'gh pr checkout -fb x 12', 'gh pr checkout 12 -b main --force',
  'gh pr checkout https://github.com/o/r/pull/12 --force', 'gh pr checkout -R o/r 12 --force', 'gh pr checkout 12 --repo=o/r -f', 'gh pr checkout 12 --force=false',
  'gh co 12 --force', 'gh co -f 12',
  // gh repo sync（ローカルの枝と、行き先を書いたリモートのフォークの枝）。
  'gh repo sync --force', 'gh repo sync --force=true', 'gh repo sync owner/repo --force', 'gh repo sync --branch main --force', 'gh repo sync -b main --force',
  'gh repo sync --source o/r --force', 'gh repo sync -s o/r owner/repo --force',
  // 全体の -R を前に書いた形。
  'gh -R o/r pr checkout 12 --force', 'gh --repo o/r repo sync --force'];
// 包んだ形（前置き・ランナー・入れ子のシェル・複合・実行ファイルの名前）。分解がほどくので同じ理由で止まる。
const wrapGhCommand = command => [`bash -c "${command}"`, `sudo ${command}`, `cd x && ${command}`, `${command}; echo done`, `npx ${command}`, `timeout 60 ${command}`,
  command.replace(/^gh /, 'gh.exe '), command.replace(/^gh /, 'C:/bin/GH.EXE ')];
// bash だけの書き方（環境変数の前置き）。
const wrapGhCommandBash = command => [`env GH_TOKEN=x ${command}`, `X=1 ${command}`];
const GH_PASSING = [
  // 強制でない checkout・sync（-b の値 f・枝の名前の -force は旗ではない）。
  'gh pr checkout 12', 'gh pr checkout 12 -b fix', 'gh pr checkout -b f 12', 'gh pr checkout 12 -bf', 'gh pr checkout 12 -b fix-force', 'gh pr checkout 12 --detach',
  'gh pr checkout 12 --recurse-submodules', 'gh co 12', 'gh repo sync', 'gh repo sync owner/repo', 'gh repo sync --branch main', 'gh repo sync --source o/r',
  // ほかの gh。
  'gh pr create --fill', 'gh pr list', 'gh pr view 12', 'gh pr status', 'gh release create v1.0.0', 'gh repo view', 'gh repo clone o/r',
  // 文言の中の語。
  'git commit -m "fix: gh pr checkout 12 --force を止める"', 'echo "gh repo sync --force"', 'grep -rn "gh pr checkout --force" docs', 'rg "gh co 12 --force" docs'];

test('gh pr checkout --force・gh co --force・gh repo sync --force を包み方を問わず止め、強制でない形・ほかの gh・文言は通す', () => {
  for (const shell of ['bash', 'powershell']) {
    for (const command of GH_FORCE_CHECKOUTS) {
      assert.match(judge(command, { shell }) ?? '', GIT_DESTRUCTIVE, `${shell}: ${command}`);
      assert.match(judge(command, { shell }) ?? '', /ブランチの上書き/, `${shell}: ${command}`);
      for (const wrapped of wrapGhCommand(command)) assert.match(judge(wrapped, { shell }) ?? '', GIT_DESTRUCTIVE, `${shell}: ${wrapped}`);
    }
    for (const command of GH_PASSING) assert.equal(judge(command, { shell }), null, `${shell}: ${command}`);
  }
  for (const command of GH_FORCE_CHECKOUTS) for (const wrapped of wrapGhCommandBash(command)) assert.match(judge(wrapped, { shell: 'bash' }) ?? '', GIT_DESTRUCTIVE, `bash: ${wrapped}`);
  // 無人の drive の gh の deny は今のまま（強制でない形も止める）。強制の形は git の理由が先に当たる。
  for (const command of ['gh pr checkout 12', 'gh repo sync', 'gh pr create --fill']) assert.match(judge(command, { unattendedDeny: UNATTENDED_DENY_DEFAULT }) ?? '', /無人の drive/, command);
  assert.match(judge('gh pr checkout 12 --force', { unattendedDeny: UNATTENDED_DENY_DEFAULT }) ?? '', GIT_DESTRUCTIVE);
  // 同じ入力のほかのコマンドの規則は今のまま当たる。
  assert.match(judge('gh pr view 12 && rm -rf build') ?? '', /フォルダーごとの削除/);
  assert.match(judge('gh pr checkout 12 && git push --force') ?? '', GIT_DESTRUCTIVE);
});

// ---- 0.8.3 の予備の規則（LEGACY_083）の git の判定の速さと結果 ----
// 元の正規表現は \bgit\b[^\n]*\b(?:push\b[^\n]*…|clean\s+-[^\n]*f) の [^\n]* が 2 段に重なり、同じ語を並べた長い入力で 3 乗の時間になる
// （元の正規表現のままだと、関門の上限の内側の 2 万字の x "git push …" が正規表現だけで約 9 秒かかり、hook の時間の予算 6 秒を超えて ask・none のはずが deny になる）。
// [名前, シェル, 長さから形を作る関数]。どれも関門の上限（2 万字・語の数）の内側に収まる 1 語の並び。
const fillToLength = (head, unit, tail, length) => head + unit.repeat(Math.floor((length - head.length - tail.length) / unit.length)) + tail;
const LEGACY_GIT_WORST = [
  ['x "git push …"', length => fillToLength('x "', 'git push ', '"', length)],
  ['x git-push-…', length => fillToLength('x ', 'git-push-', '', length)],
  ['x "git clean -…"', length => fillToLength('x "', 'git clean -', '"', length)],
  ["x 'git push -…'", length => fillToLength("x '", 'git push -', "'", length)],
  ['npx dotenv -- x "git push …"', length => fillToLength('npx dotenv -- x "', 'git push ', '"', length)],
  ['npx dotenv -- x git-push-…', length => fillToLength('npx dotenv -- x ', 'git-push-', '', length)],
];

test('予備の規則の git の判定は長い入力でも線形（1 万字と 2 万字の時間の比が 3 倍より小さい）で、2 万字の最悪の形も hook の判定が 2 秒の内に関門の結果を返す', async (t) => {
  const { gateOfShells, LIMITS } = await import('../tools/lib/command-gate.mjs');
  const { commandGate, policyJudgment } = await import('../tools/lib/hook-policy.mjs');
  // CPU 時間（3 回の最小値）。GC などの揺れで数十 ms が倍になっても落ちないよう、1 万字の側は 100 ms を下限にして比べる（3 乗なら 2 万字で数秒になるので見逃さない）。
  const cpu = () => { const used = process.cpuUsage(); return (used.user + used.system) / 1000; };
  const timeOf = (text, shell) => {
    let best = Infinity;
    for (let round = 0; round < 3; round += 1) {
      const started = cpu();
      judge(text, { shell });
      best = Math.min(best, cpu() - started);
    }
    return best;
  };
  for (const shell of ['bash', 'powershell']) {
    for (const [name, make] of LEGACY_GIT_WORST) {
      const small = make(10000), large = make(20000);
      assert.ok(large.length <= LIMITS.chars && large.length > LIMITS.chars * 0.95, `${shell}: ${name}: ${large.length} 字`);
      assert.equal(gateOfShells(large, { shells: [shell] }).oversize, false, `${shell}: ${name} は関門の上限の内側`);
      const smallMs = timeOf(small, shell), largeMs = timeOf(large, shell);
      assert.ok(largeMs < Math.max(smallMs, 100) * 3, `${shell}: ${name}: 1 万字 ${smallMs.toFixed(0)} ms、2 万字 ${largeMs.toFixed(0)} ms`);
      t.diagnostic(`${shell}: ${name}: 1 万字 ${smallMs.toFixed(0)} ms、2 万字 ${largeMs.toFixed(0)} ms`);
    }
  }
  // hook の判定の全体（同じ process。時間の予算の worker の中で走るのと同じ関数）に 2 万字の最悪の形を通すと、2 秒の内に関門の結果がそのまま返る。
  const command = LEGACY_GIT_WORST[0][1](20000);
  const input = { tool_name: 'Bash', tool_input: { command }, cwd: repo };
  const gate = await commandGate(repo, command, ['bash'], false);
  assert.equal(gate.oversize, false);
  const started = performance.now();
  const decision = await policyJudgment(repo, input, { env: {} });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2000, `policyJudgment: ${elapsed.toFixed(0)} ms`);
  assert.equal(decision.action, gate.action, `関門 ${gate.action}・判定 ${decision.action}: ${decision.reason}`);
  assert.equal(decision.reason, gate.reason);
  t.diagnostic(`policyJudgment: ${elapsed.toFixed(0)} ms、${decision.action}`);
});

test('予備の規則の git の判定は元の正規表現と同じ結果（部品 5 個までの総当たりと、決まった種の乱数）', (t) => {
  // 元の LEGACY_083 の git の正規表現の写し（結果を比べる基準）。
  const OLD = /\bgit\b[^\n]*\b(?:push\b[^\n]*(?:--force(?:-with-lease)?|-f)(?:\s|$)|reset\s+--hard|clean\s+-[^\n]*f)/i;
  const differences = [];
  const compare = text => { const old = OLD.test(text); if (old !== legacyGit(text) && differences.push(text) > 20) throw new Error('違いが多すぎる: ' + JSON.stringify(differences)); return old; };
  // 総当たり: 語・旗の部品と区切り（空白・タブ・改行・語の文字）を 5 個まで並べたすべての組。
  // 大文字の F（`git clean -F`）も入れる（小文字の f だけを見る誤りを捕まえるため）。
  const PARTS = ['git', 'push', 'reset', 'clean', '--force', '-with-lease', '-f', '--hard', '-', 'f', ' ', '\n', 'x', 'GIT', '\t', 'Fpush', '-F'];
  let count = 0, positive = 0;
  const walk = (text, depth) => {
    count += 1;
    if (compare(text)) positive += 1;
    if (depth < 5) for (const part of PARTS) walk(text + part, depth + 1);
  };
  walk('', 0);
  assert.deepEqual(differences, [], '総当たりの違い');
  assert.equal(count, (PARTS.length ** 6 - 1) / (PARTS.length - 1));
  assert.ok(positive >= 300, `止める形 ${positive} 件`);
  // 乱数（線形合同法、種は固定）: 1 字の部品と語の部品を 1〜30 個並べる。
  const CHARS = ['g', 'i', 't', 'p', 'u', 's', 'h', 'r', 'e', 'c', 'l', 'a', 'n', '-', 'f', 'F', 'o', 'd', ' ', '\n', '\t', '\r', 'w', 'x', '_', '.', '"'];
  const WORDS = ['git ', 'push ', 'reset ', 'clean ', '--force', '-with-lease', '-f', '--hard', ' -', 'f', '\n', ' ', 'x', 'git-push', 'GIT', 'Push', 'CLEAN', 'git clean -'];
  let seed = 12345;
  // 上位のビットから取る（下位のビットの偏りで、1 字の部品と語の部品が混ざりにくくならないように）。
  const random = k => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor(seed / 4294967296 * k); };
  let fuzzPositive = 0;
  for (let index = 0; index < 1000000; index += 1) {
    let text = '';
    const length = 1 + random(30);
    for (let part = 0; part < length; part += 1) text += random(2) ? CHARS[random(CHARS.length)] : WORDS[random(WORDS.length)];
    if (compare(text)) fuzzPositive += 1;
  }
  assert.deepEqual(differences, [], '乱数の違い');
  assert.ok(fuzzPositive > 1000, `乱数で止める形 ${fuzzPositive} 件`);
  t.diagnostic(`総当たり ${count} 件（止める形 ${positive}）、乱数 1000000 件（止める形 ${fuzzPositive}）、違い 0`);
  // 0.8.3 の止める・通す代表の形。
  for (const text of ['git push --force', 'git push origin main -f', 'git push --force-with-lease', 'git reset --hard', 'git reset \n --hard', 'git clean -fdx', 'git clean -d -f', 'git clean \n -xf', 'x "git push -f origin"', 'GIT PUSH -F'])
    assert.equal(compare(text) && legacyGit(text), true, text);
  for (const text of ['git push', 'git push origin -force', 'git push --forced', 'x "git push -f"', 'git reset --soft', 'git clean -n', 'git clean -d\nf', 'git status\npush x -f', 'digit push -f', 'git pushed -f', 'git\npush -f', ''])
    assert.equal(compare(text) || legacyGit(text), false, text);
  assert.deepEqual(differences, [], '代表の形の違い');
});

// ---- 語の分け方の外にあった、フォルダーごとの削除の形 ----
const RECURSIVE_REASON = /フォルダーごとの削除/;
const deniedAsRecursive = (text, shell) => assert.match(commandViolation(text, { shell }) ?? '', RECURSIVE_REASON, `${shell}: ${text}`);
// 止めない側は、関門が何も言わない入力として読む（名前の途中のハイフンを旗と読まない式を使う。hook が渡す gateSilent と同じ）。
const notStopped = (text, shell) => assert.equal(commandViolation(text, { shell, gateSilent: true }), null, `${shell}: ${text}`);

test('PowerShell で、再帰の一覧をパイプで削除へ渡す形は deny。別名・略・大文字・絞り込みや並べ替えを挟む形・; や && の後ろ・別のシェルから包んだ形も同じ。再帰の無い一覧と、削除へ渡さない一覧は止めない', () => {
  for (const text of ['Get-ChildItem docs -Recurse | Remove-Item -Force', 'Get-ChildItem docs -Recurse -Filter *.tmp | Remove-Item', 'gci docs -r | ri', 'ls docs -rec | del', 'dir docs -Recurse | rm', 'dir docs /s | del',
    'gci docs -s | ri', 'GET-CHILDITEM docs -RECURSE | REMOVE-ITEM', 'Get-ChildItem "docs" -Recurse | Remove-Item', 'Get-ChildItem -Path docs -Recurse:$true | Remove-Item', 'Get-ChildItem docs \u2013Recurse | Remove-Item',
    'Get-ChildItem docs -Recurse | Where-Object { $_.Length -gt 0 } | Remove-Item', 'Get-ChildItem docs -Recurse | Select-Object -First 3 | Remove-Item', 'Get-ChildItem docs -Recurse | Sort-Object Name | Remove-Item -Force',
    'Get-ChildItem docs -Recurse -File | Remove-Item -WhatIf', 'cd src; Get-ChildItem docs -Recurse | Remove-Item', 'echo a && Get-ChildItem docs -Recurse | Remove-Item',
    `gci docs -r | ${'Select-Object * | '.repeat(40)}ri`]) deniedAsRecursive(text, 'powershell');
  for (const text of ['pwsh -c "Get-ChildItem docs -Recurse | Remove-Item -Force"', 'powershell -Command "gci docs -r | ri"']) deniedAsRecursive(text, 'bash');
  for (const text of ['Get-ChildItem docs | Remove-Item', 'Get-ChildItem docs -Recurse:$false | Remove-Item', 'Get-ChildItem docs -Recurse: $false | Remove-Item', 'Get-ChildItem docs -Recurse', 'Get-ChildItem docs -Recurse | Select-String foo',
    'Get-ChildItem -Recurse | Measure-Object', 'Get-ChildItem docs -Recurse; Remove-Item docs/a.md', 'Get-ChildItem docs -Recurse | Out-File list.txt; rm list.txt', 'Get-ChildItem docs -Recurse | Remove-Variable x',
    'echo "Get-ChildItem -Recurse | Remove-Item"', 'dir /s docs', 'del docs\\a.md', 'rm -f docs/a.md', 'rm docs/order-form.md']) notStopped(text, 'powershell');
  notStopped('echo "Get-ChildItem -Recurse | Remove-Item"', 'bash');
});

test('rm の短い旗の長い束（-rvvvv・-Irvvv）に r・R があれば deny。r の無い束・名前の途中のハイフン・-- の後ろの名前・ほかの道具の長い旗は止めない', () => {
  for (const text of ['rm -rvvvv docs', 'rm -Irvvv docs', 'rm -vvvvvR docs', 'rm docs -dvvvvr', 'echo a; rm -rvvvv docs', "echo a && rm -Irvvv 'docs'", 'bash -c "rm -rvvvv docs"', 'sudo rm -rvvvv docs']) deniedAsRecursive(text, 'bash');
  for (const text of ['rm -f docs/a.md', 'rm -v docs/a.md', 'rm -vvvvvv docs/a.md', 'rm docs/order-form.md', 'rm -v docs/my-rvvvv-file.md', 'rm -v -- -rvvvvv', 'git commit -m "rm -rvvvv docs"',
    'aws s3 rm s3://bucket/key -region us-east-1', 'aws s3 ls --region us-east-1']) notStopped(text, 'bash');
  // PowerShell の rm（Remove-Item の別名）の長い旗は、rm の短い旗の束ではない。
  for (const text of ['rm docs/a.md -ErrorAction SilentlyContinue', 'rm docs/a.md -Verbose']) notStopped(text, 'powershell');
});

test('cmd で /s を命令の名前や別の切り替えに続けて書いた削除（rd/s・rmdir/s/q・del/s・del /q/s・erase/s）は deny。/s の無い形・一覧・文字列の中の言及は止めない', () => {
  for (const text of ['rd/s docs', 'rmdir/s/q docs', 'del/s docs', 'del /q/s docs', 'erase/s docs', 'erase /f/s/q docs', 'RD/S/Q docs', 'rd /q/s "docs"', 'del docs /q/s', 'rd/q docs /s', 'echo a & rd/s docs', 'echo a && del/s docs',
    'cmd /c "rd/s/q docs"', 'if exist docs rd/s/q docs', 'if not exist x del/s docs', 'if exist docs del /q/s docs', 'if "%A%"=="b" rd/s docs', 'if %A% equ 1 rd/s/q docs', 'if %A% NEQ 1 del /q/s docs', 'if not 1 lss 2 rd/s docs', 'if a == b rd/s docs', 'if exist a (echo b) else rd/s/q docs', 'for /d %i in (*) do rd/s/q %i', 'for %i in (a b) do @rd/s/q %i',
    'start /b rd/s/q docs']) deniedAsRecursive(text, 'cmd');
  for (const text of ['cmd /c "if exist dist rmdir/s/q dist"', 'cmd //c "rd/s/q docs"', 'cmd //c "cd src && del /q/s docs"']) deniedAsRecursive(text, 'bash');
  deniedAsRecursive('cmd /c "rmdir/s/q docs"', 'bash');
  deniedAsRecursive('cmd /c "rd/s docs"', 'powershell');
  for (const text of ['del docs\\a.md', 'del /q docs\\a.md', 'del/q docs\\a.md', 'del /f/q docs\\a.md', 'rd docs', 'dir /s docs', 'dir/s docs', 'git commit -m "rd/s docs"', 'echo rd/s docs', 'if exist docs\\a.md del docs\\a.md', 'if exist docs dir /s docs', 'for %i in (a b) do del/q %i', 'git add rd/s']) notStopped(text, 'cmd');
  for (const text of ['cmd //c "dir /s docs"', 'cmd //c "dir/s docs"']) assert.doesNotMatch(commandViolation(text, { shell: 'bash', gateSilent: true }) ?? '', RECURSIVE_REASON, text);
  for (const shell of ['bash', 'powershell']) notStopped('git commit -m "rd/s docs"', shell);
});

test('.NET の削除（[IO.Directory]::Delete(場所, $true)・(Get-Item 場所).Delete($true)）は deny。2 つ目の引数が無い・偽の Delete、引数の無い .Delete()、引用やコメントの中の言及は止めない', () => {
  for (const text of ['[IO.Directory]::Delete("docs",$true)', '[System.IO.Directory]::Delete("docs", $true)', '(Get-Item docs).Delete($true)', "[system.io.directory]::delete('docs', $TRUE)", '[IO.Directory]::Delete( "docs" , 1 )',
    'cd src; [IO.Directory]::Delete("docs",$true)', 'echo a && [IO.Directory]::Delete("docs",$true)', '(gi docs).Delete($true)', "(Get-Item 'docs').Delete( $true )", '$d = Get-Item docs; $d.Delete($true)',
    "[System.IO.DirectoryInfo]::new('docs').Delete($true)", '[IO.Directory]:: Delete("docs",$true)', '(Get-Item docs).\nDelete($true)', '(Get-Item docs)."Delete"($true)', "[IO.Directory]::'Delete'(\"docs\",$true)",
    '(Get-Item docs).Delete.Invoke($true)', '[IO.Directory]::Delete((Join-Path $PWD "docs"), $true)', '[IO.Directory]::Delete("a,b", $true)', '[IO.Directory]::Delete("docs", $recurse)', '$t = [IO.Directory]; $t::Delete("docs", $true)', '[IO.Directory]::Delete("docs", $true',
    "# 片付け\n[IO.Directory]::Delete(\"docs\",$true)", "# don't\n[IO.Directory]::Delete(\"docs\",$true)",
    // 引用・コメントの始まりに見えて閉じない字の後ろも読む（語の途中の @' と <# は、引用やコメントの始まりではない）。
    "echo x@'y'; (gi docs).Delete($true)", 'git log --author=me@"x.com"; [IO.Directory]::Delete("docs",$true)', 'echo a<#b; (gi docs).Delete($true)', "echo 'a; (gi docs).Delete($true)"]) deniedAsRecursive(text, 'powershell');
  for (const text of ["pwsh -c '[IO.Directory]::Delete(\"docs\",$true)'", "powershell -Command '(Get-Item docs).Delete($true)'"]) deniedAsRecursive(text, 'bash');
  for (const text of ['[IO.Directory]::Delete("docs")', '[IO.Directory]::Delete("docs",$false)', '[IO.Directory]::Delete("docs", 0)', '(Get-Item docs).Delete()', '(Get-Item docs).Delete($false)', '[IO.File]::Delete("docs/a.md")',
    '[IO.Directory]::Delete("a,b")', '$client.Delete($id)', '$client.Delete("api/items/1")', '$table.Delete($key, $true)', '[Store]::Delete($a, $b)', "Write-Output '[IO.Directory]::Delete(\"docs\",$true)'", 'echo "(Get-Item docs).Delete($true)"', 'git commit -m "[IO.Directory]::Delete(docs, $true) を止める"',
    'Get-Item docs # [IO.Directory]::Delete("docs",$true)', '<# (Get-Item docs).Delete($true) #> Get-Item docs', "@'\n[IO.Directory]::Delete(\"docs\",$true)\n'@ | Out-File note.txt"]) notStopped(text, 'powershell');
  notStopped("echo \"[IO.Directory]::Delete('docs',1)\"", 'bash');
});
