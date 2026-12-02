// hook の関門のモジュール（tools/lib/command-gate.mjs と tools/lib/danger-words.mjs）。
// 確かめること: 関門で塞がる項目の題の形と見つかった反例が承認になる、日常の形は何もしない、
// 今の deny の試験の入力で語が見つからないのは無人の drive だけで止める語だけ、大きさの検査、規則と閉じた一覧の細部。
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LIMITS, MARKS, gateOf, limitOf, scanCommand, sizeOf } from '../tools/lib/command-gate.mjs';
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
  assert.ok(!marks('git commit -m "日本語 の文言"').has(MARKS.drift));
  assert.ok(marks('git commit -m "日本語の文言"').has(MARKS.drift));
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
