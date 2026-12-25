// hook の関門の危険な語の組と正規化（tools/lib/danger-words.mjs）。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BUN_BUILTIN, DANGER_TABLE, PNPM_BUILTIN, YARN_BUILTIN, dangerOf, databricksInvoked, databricksMentions, gitConfigWrite, isAnchor, namesGuardedPlace, normalizeText, wordsOf } from '../tools/lib/danger-words.mjs';

const ch = code => String.fromCharCode(code);
const ids = (text, options = {}) => dangerOf(text, options).groups.map(group => group.id);
const certainIds = (text, options = {}) => dangerOf(text, options).groups.filter(group => group.certain).map(group => group.id);

test('Unicode のダッシュ・全角・ゼロ幅の文字は正規化で - と ASCII になり、危険な語として拾える', () => {
  for (const code of [0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0xFE58, 0xFE63, 0xFF0D]) {
    const dash = ch(code);
    assert.equal(normalizeText(`${dash}${dash}force`), '--force', code.toString(16));
    assert.ok(certainIds(`git push ${dash}${dash}force`).includes('git'), `U+${code.toString(16)}`);
  }
  // 全角（NFKC）。
  const wide = [...'git push --force'].map(letter => letter === ' ' ? ' ' : ch(letter.charCodeAt(0) + 0xFEE0)).join('');
  assert.ok(wordsOf(wide).has('git') && wordsOf(wide).has('push') && wordsOf(wide).has('--force'), wide);
  assert.ok(certainIds(wide).includes('git'));
  // ゼロ幅・不可視の文字。
  for (const code of [0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF, 0x00AD]) assert.ok(wordsOf(`gi${ch(code)}t pu${ch(code)}sh`).has('git'), code.toString(16));
  // 大文字。
  assert.ok(wordsOf('GIT PUSH --FORCE').has('--force'));
});

test('引用・逃がし文字で割った語は、消した形と割った形の和で拾える', () => {
  const cases = [
    ["g''it push --force", 'git'], ['"git" push --force', 'git'], ['git pu\\sh --force', 'push'], ['git pu`sh --force', 'push'], ['git p^ush --force', 'push'],
    ['g"i"t push --force', 'git'], [`Start-Process git -ArgumentList (${ch(0x2018)}push${ch(0x2019)},${ch(0x2018)}--force${ch(0x2019)})`, '--force'],
    ["cp x $'\\x68arness/router.json'", 'harness/router.json'], ['C:\\tools\\databricks.exe bundle deploy', 'databricks'], ['/usr/bin/git.exe push', 'git'],
    ['Remove-Item -LiteralPath:harness\\x', 'harness'], ['Remove-Item -LiteralPath:harness/x', 'harness/x'],
  ];
  for (const [text, word] of cases) assert.ok(wordsOf(text).has(word), `${text} → ${[...wordsOf(text)].join(' ')}`);
});

test('printf・echo -e が解く \\n・\\t・\\r（PowerShell の `n・`t）は区切りとして扱う', () => {
  for (const text of ["printf 'x:\\n\\tgit push --force'", "echo -e 'a\\rgit push --force'", 'Write-Output "x`ngit push --force"', 'Start-Process git -ArgumentList "push`t-f"']) {
    const words = wordsOf(text);
    assert.ok(words.has('git') || words.has('push'), `${text} → ${[...words].join(' ')}`);
  }
  assert.ok(ids("printf 'x:\\n\\tgit push --force'").includes('git'));
});

// 時間の比の試験は、同じ PC の混雑で片方の計測だけが膨らむと上限を超えうる（0.15.0 の更新試験で比 31.2）。
// 小と大を交互に測ってそれぞれの最小値で比を取り、比が上限を超えた時だけ測り直す（全回が上限を超えた時だけ落ちる）。
// 線形なら比は約 10、2 乗なら約 100 なので、上限 20 倍で分かれる。
function elapsedOf(fn, input) { const started = process.hrtime.bigint(); fn(input); return Number(process.hrtime.bigint() - started) / 1e6; }
function ratioOf(fn, small, large, pairs = 5) {
  let smallBest = Infinity, largeBest = Infinity;
  for (let index = 0; index < pairs; index += 1) {
    smallBest = Math.min(smallBest, elapsedOf(fn, small));
    largeBest = Math.min(largeBest, elapsedOf(fn, large));
  }
  return largeBest / smallBest;
}
function assertRatioWithin(label, fn, small, large, { limit = 20, attempts = 3 } = {}) {
  fn(small); fn(large); // 最初の実行（JIT）を外す
  const ratios = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    ratios.push(ratioOf(fn, small, large));
    if (ratios.at(-1) <= limit) return;
  }
  assert.fail(`${label}: ${attempts} 回測り直しても時間の比が ${limit} 倍を超えた（各回の比 ${ratios.map(ratio => ratio.toFixed(1)).join('・')}）`);
}
test('語の集合をつくる処理は、10,000 字と 100,000 字の入力を交互に 5 組回した最小値で、時間の比が 20 倍を超えない（超えた時だけ 3 回まで測り直す）', () => {
  // 危険な語・引用・逃がし・ゼロ幅・\n を混ぜた、入れ子の繰り返しの正規表現に不利な形を含む入力。
  const unit = `git push --force "a b" pu\\sh g''it ${ch(0x2013)}${ch(0x200B)} rm -rf tools/ $'\\x68' printf 'x\\n' {{{ ((( <<'EOF' `;
  const make = length => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
  const small = make(10000), large = make(100000);
  assertRatioWithin('wordsOf', wordsOf, small, large);
  assertRatioWithin('dangerOf', text => dangerOf(text, { loose: true, product: { frozen: ['tests/a.test.mjs'] } }), small, large);
  // 区切りの無い長い 1 語（パスの前を外す正規表現の 2 乗を防ぐ）も同じ。
  const longWord = length => `x${'/a'.repeat(length / 2)}`;
  assertRatioWithin('1 語の wordsOf', wordsOf, longWord(10000), longWord(100000));
});

test('表: 危険な語の組の表の各行は id・起点・案件だけか・下位コマンドまでの組・確実な組を持つ', () => {
  const rows = DANGER_TABLE.map(row => row.id);
  assert.deepEqual(rows, ['git', 'databricks', 'script', 'prod-script', 'delete', 'protected', 'frozen', 'toplevel', 'places', 'sql', 'db', 'stop', 'bypass', 'cloud', 'gh', 'publish', 'rest']);
  for (const row of DANGER_TABLE) {
    assert.equal(typeof row.loose, 'function', row.id);
    assert.equal(typeof row.certain, 'function', row.id);
    assert.equal(typeof row.productOnly, 'boolean', row.id);
  }
  assert.deepEqual(DANGER_TABLE.filter(row => row.productOnly).map(row => row.id), ['protected', 'frozen', 'toplevel']);
  // 起点の無い組（権限の回避）は、どの段の先頭でも起点にならない。
  assert.equal(isAnchor('bypass', 'claude'), false);
  assert.equal(isAnchor('git', 'git'), true);
  assert.equal(isAnchor('git', 'git-push'), true);
  assert.equal(isAnchor('git', 'chronic'), false);
  assert.equal(isAnchor('script', 'npm'), true);
  // スクリプトのランナーの組の起点は設計の表どおりランナーだけ。インタプリタは本番向けの配備スクリプトの名前の組（prod-script）だけの起点。
  for (const program of ['node', 'python', 'python3', 'py', 'deno', 'bash', 'sh', 'pwsh']) {
    assert.equal(isAnchor('script', program), false, program);
    assert.equal(isAnchor('prod-script', program), true, program);
  }
  // SQL の組の起点にインタプリタを入れない（node x.mjs mysql drop database prod の node を起点にしない）。
  for (const program of ['node', 'python', 'deno', 'bun']) assert.equal(isAnchor('sql', program), false, program);
  assert.equal(isAnchor('sql', 'psql'), true);
  assert.equal(isAnchor('protected', 'echo'), false);
  assert.equal(isAnchor('protected', 'echo', { redirect: true }), true);
});

test('表: 設計の表の行と、今の判定が止める語が組になる', () => {
  const product = { frozen: ['tests/sales.test.ts'] };
  const expect = [
    // git: git-<下位>・略記の前方一致・send-pack・subtree・設定のキー
    ['git-branch -D x', 'git', true], ['git-stash drop', 'git', true], ['git fetch --forc origin', 'git', true], ['git fetch --fo origin', 'git', true], ['git fetch --prune- origin', 'git', true],
    ['git commit --no-veri -m x', 'git', true], ['git commit -anm x', 'git', true], ['git send-pack origin main', 'git', false], ['git subtree push -P x origin main', 'git', false],
    ['git -c gc.reflogExpire=now gc', 'git', true], ['git -c remote.origin.fetch=+refs/*:refs/* fetch', 'git', true], ['git -c fetch.prune=true fetch', 'git', true],
    ['git config core.hooksPath /dev/null', 'git', true], ['git push origin main', 'git', false], ['git update-ref -d refs/heads/x', 'git', true],
    // Databricks・REST
    ['databricks bundle deploy -t prod', 'databricks', true], ['databricks clusters list', 'databricks', false],
    ['curl -X POST https://h/api/2.0/clusters/delete -d x', 'rest', true], ['Invoke-RestMethod https://h/api//2.1/jobs/list', 'rest', false],
    // スクリプトのランナー・本番向けの配備スクリプト
    // 本番向けの配備スクリプトの名前はランナーの組と別の組（prod-script。インタプリタを起点にするのはこの組だけ）。
    ['npm run deploy', 'script', true], ['make deploy', 'script', true], ['bash scripts/deploy-prod.sh', 'prod-script', true], ['node release.mjs release:production', 'prod-script', true],
    ['npm run prod-release', 'script', true], ['npm run prod-release', 'prod-script', true],
    // 削除・DB・停止・SQL・クラウド・権限の回避・GitHub・公開
    ['rm -rf x', 'delete', true], ['find . -delete', 'delete', true], ['rm x', 'delete', false],
    ['dropdb app', 'db', true], ['mysqladmin drop app', 'db', true], ['rails db:drop:all', 'db', true], ['rails db:schema:load', 'db', true], ['php artisan migrate:refresh', 'db', true],
    ['npx prisma migrate reset', 'db', true], ['dotnet ef database update 0', 'db', true], ['dotnet-ef database drop -f', 'db', true], ['python manage.py migrate app zero', 'db', true],
    ['mix ecto.rollback --all', 'db', true], ['sequelize db:migrate:undo:all', 'db', true], ['flyway clean', 'db', true], ['liquibase dropAll', 'db', true], ['goose reset', 'db', true],
    ['sqlx database reset', 'db', true], ['diesel database reset', 'db', true],
    ['kill $(lsof -t -i:3000)', 'stop', true], ['kill -9 -1', 'stop', true], ['pkill node', 'stop', true], ['Stop-Process -Name node', 'stop', true],
    ['psql -c "DROP TABLE x"', 'sql', true], ['curl -d "DELETE FROM t" https://h/sql', 'sql', true], ['npx dotenv -- TRUNCATE TABLE x', 'sql', true], ['docker exec db truncate orders', 'sql', true],
    ['aws s3 rm s3://b --recursive', 'cloud', true], ['aws s3api delete-bucket --bucket b', 'cloud', true], ['rclone purge r:b', 'cloud', true], ['az storage blob delete-batch -s c', 'cloud', true],
    ['claude --dangerously-skip-permissions', 'bypass', true], ['claude --permission-mode bypassPermissions', 'bypass', true], ['gemini --approval-mode yolo', 'bypass', true],
    ['pwsh -e ZQBjAGgAbwA=', 'bypass', true], ['iex $x', 'bypass', true],
    ['gh pr merge 1 --admin', 'gh', false], ['gh pr checkout 12 --force', 'gh', true], ['gh repo sync --force', 'gh', true],
    ['npm publish', 'publish', true], ['cargo publish', 'publish', true],
    // 場所の候補（cd の回数）
    ['cd a; cd b; cd c; cd d; cd e; npm run build', 'places', true],
  ];
  for (const [text, id, certain] of expect) {
    const group = dangerOf(text, { loose: true }).groups.find(item => item.id === id);
    assert.ok(group, `${text} → ${ids(text, { loose: true })}`);
    assert.equal(group.certain, certain, `${text} の確実な組 → ${JSON.stringify(group)}`);
  }
  // 案件でだけ当てる行（管理ファイル・凍結のパス・最上位への写し）。
  const productCases = [
    ['echo x > tools/agent-hook.mjs', 'protected'], ['New-Item -Path work\\tasks -Name APP-09.md', 'protected'], ['tar -xzf a.tgz -C tools', 'protected'],
    ['Set-Location -LP:.\\work\\tasks; Set-Content APP-01.md x', 'protected'], ['cd .\\work; echo x > tasks\\APP-01.md', 'protected'],
    [`Set-Content ${ch(0x2018)}harness\\router.json${ch(0x2019)} x`, 'protected'], ['cp x h\\arness/router.json', 'protected'], ['echo x >| tools/agent-hook.mjs', 'protected'],
    [`node -e "require('fs').appendFileSync('AGENTS.md','x')"`, 'protected'], ['python -c "import shutil; shutil.rmtree(\'.claude\')"', 'protected'],
    ['rm -rf .git', 'protected'], ['echo x > ~/.claude/settings.json', 'protected'], ['echo x > docs/product/requirements/other.md', 'protected'],
    ['sed -i s/a/b/ tests/sales.test.ts', 'frozen'], ['cd apps && sed -i s/a/b/ ../tests/sales.test.ts', 'frozen'],
    ['cp -r src/. .', 'toplevel'], ['rsync -a src/ .', 'toplevel'], ['robocopy src . /e', 'toplevel'], ['Copy-Item src\\* .', 'toplevel'],
  ];
  for (const [text, id] of productCases) {
    assert.ok(ids(text, { product, loose: true }).includes(id), `${text} → ${ids(text, { product, loose: true })}`);
    assert.ok(!ids(text, { loose: true }).includes(id), `${text} は案件でない時は ${id} を当てない`);
  }
  // 読み取りは管理ファイルの組にならない。
  for (const text of ['cat tools/agent-hook.mjs', 'ls .claude/', 'grep -r x harness/']) assert.ok(!ids(text, { product }).includes('protected'), text);
});

test('表: ランナーの組は、読み切れる時は deploy の語、loose で下位コマンド、name で名前だけ', () => {
  assert.deepEqual(ids('npm run build'), []);
  assert.deepEqual(ids('npm run build', { loose: true }), ['script']);
  assert.deepEqual(ids('yarn release', { loose: true }), ['script']);
  assert.deepEqual(ids('pnpm stop', { loose: true }), ['script']);
  assert.deepEqual(ids('npm ci', { loose: true }), []);
  assert.deepEqual(ids('npm ci', { loose: 'name' }), ['script']);
  assert.deepEqual(ids('bun scripts/x.mts', { loose: true }), []);
  // 普通の語でもあるランナーの名前（task・make）は段の 1・2 語目だけ。
  assert.deepEqual(ids('node tools/harness.mjs task create --title x', { loose: true }), []);
  assert.deepEqual(ids('chronic make deploy-all', { loose: true }), ['script']);
});

test('表: git config の書き込みは安全なキーの閉じた一覧の外なら組（読み取り・安全なキーは組にしない）', () => {
  const split = text => text.split(' ');
  for (const text of ['git config user.email a@b', 'git config --get core.pager', 'git config --list', 'git config core.pager', 'git -C x config pull.rebase true', 'git config get alias.st']) assert.equal(gitConfigWrite(split(text)), false, text);
  for (const text of ['git config core.pager less', 'git config set alias.st status', 'git config --file x user.name y', 'git config --unset core.hooksPath', 'git config --global core.editor vim', 'git-config core.pager x']) assert.equal(gitConfigWrite(split(text)), true, text);
  assert.ok(ids('git config core.pager less').includes('git'));
});

test('表: データの範囲（exclude）の中の語は拾わず、管理ファイルの名前は全体から拾う', () => {
  const text = 'git commit -m "git push --force"';
  const start = text.indexOf('"'), end = text.length;
  assert.deepEqual(ids(text, { exclude: [[start, end]] }), []);
  assert.ok(ids(text).includes('git'));
  const write = 'tee "work/tasks/a b.md"';
  assert.ok(ids(write, { product: { frozen: [] }, exclude: [[4, write.length]] }).includes('protected'));
  // hiddenFlags: 展開・置換がある時は commit・fetch も旗が無くても組。
  assert.deepEqual(ids('git commit -m x'), []);
  assert.deepEqual(ids('git commit -m x', { hiddenFlags: true }), ['git']);
});

test('表: pnpm・yarn・bun の組込みのコマンドの一覧は command-policy.mjs と同じ', () => {
  const source = readFileSync(fileURLToPath(new URL('../tools/lib/command-policy.mjs', import.meta.url)), 'utf8');
  const listOf = name => {
    const match = new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\);`).exec(source);
    assert.ok(match, `${name} が command-policy.mjs にありません`);
    return [...match[1].matchAll(/'([^']+)'/g)].map(item => item[1]).sort();
  };
  assert.deepEqual([...YARN_BUILTIN].sort(), listOf('YARN_BUILTIN'));
  assert.deepEqual([...PNPM_BUILTIN].sort(), listOf('PNPM_BUILTIN'));
  assert.deepEqual([...BUN_BUILTIN].sort(), listOf('BUN_BUILTIN'));
});

test('databricks の組は素の語とプログラムの位置の相対のパスで作り、引数の位置の相対のパス・スクリプトの名前・別の語の一部では作らない', () => {
  for (const text of ['databricks --version', 'ls databricks src', 'sudo -u bob databricks $X', 'C:/tools/databricks.exe @a', './databricks $X', '/usr/local/bin/databricks $X', 'd=databricks', 'bin/databricks bundle deploy',
    // プログラムの位置の相対のパス。
    '.venv/bin/databricks $X', 'node_modules/.bin/databricks $X', '.venv\\Scripts\\databricks @a', 'D=.venv/bin/databricks; $D $X', 'xargs -a args.txt .venv/bin/databricks',
    'while read a; do .venv/bin/databricks $a; done', "$d = '.venv\\Scripts\\databricks'; & $d @a", 'Start-Process -FilePath .venv\\Scripts\\databricks -ArgumentList $a', 'x=$(bin/databricks $Y)',
    // 実行ファイルの置き場（bin・Scripts・.bin）の相対のパスは位置によらず組にする。
    'valgrind .venv/bin/databricks $X', 'uv run .venv/bin/databricks $X', '$p = Join-Path .venv Scripts\\databricks; & $p @a', 'ls node_modules/.bin/databricks', 'cmd /c venv\\Scripts\\databricks %A%',
    // 文の先頭のリダイレクト・/ の旗・小数と 16 進の値の後ろのプログラムの位置。
    '>log tools/databricks $X', '> log tools/databricks $X', 'start /b tools\\databricks %A%', 'timeout 1.5 tools/databricks $X', 'taskset 0x3 tools/databricks $X']) {
    assert.ok(ids(text).includes('databricks'), text);
  }
  for (const text of ['ls src/databricks', 'python -m pytest tests/databricks -q', 'bash scripts/databricks.sh', 'pip install databricks-sdk', 'cat databricks.yml',
    'npx eslint src/databricks src/app', 'sudo ls src/databricks', 'if [ -d src/databricks ]; then ls src/databricks; fi', 'bash .venv/bin/databricks.sh',
    // 前置きの値を取らない旗の後ろの引数と、引数の位置の相対のパスの後ろの命令群の名前の語。
    'npx -y prettier --write src/databricks', 'npx --no-install eslint src/databricks', 'sudo -E ls src/databricks', 'time -p pytest tests/databricks', 'env -i ls src/databricks',
    'nohup -- pytest tests/databricks', 'timeout 60 pytest tests/databricks -k jobs', 'pytest tests/databricks -k jobs']) {
    assert.ok(!ids(text).includes('databricks'), text);
  }
});

test('大文字で始まる Scripts は常に置き場、小文字の scripts は上に仮想環境らしい部分がある時だけ。全体の旗とリダイレクトを挟んだ命令群も組にする', () => {
  const command = text => dangerOf(text).groups.find(group => group.id === 'databricks')?.words ?? [];
  // 大文字で始まる Scripts（Windows の venv・tox・pipx などが作る形）は、すぐ上の部分の名前によらず置き場（位置によらず組を作る）。
  for (const text of ['uv run .tox/py312/Scripts/databricks $X', 'uv run x/Scripts/databricks $X', 'find . -exec x/Scripts/databricks {} +', 'git -c x=y x/Scripts/databricks $X',
    'uv run miniconda3\\envs\\dbx\\Scripts\\databricks $a', 'uv run $env:USERPROFILE\\pipx\\venvs\\databricks-cli\\Scripts\\databricks $a', 'ls x/SCRIPTS/databricks',
    // 小文字の scripts は、上のどれかの部分（すぐ上に限らない）が仮想環境らしい名前の時。
    'uv run .tox/py312/scripts/databricks $X', 'uv run pipx/venvs/databricks-cli/lib/scripts/databricks $X', 'uv run venv/scripts/databricks $X']) {
    assert.ok(ids(text).includes('databricks'), text);
  }
  // 規則 1 の (i)（置き場の databricks の語より後ろの命令群の語）も、大文字で始まる Scripts を置き場として読む。
  for (const text of ['ls x/Scripts/databricks jobs', 'uv run .tox/py312/scripts/databricks jobs']) assert.equal(databricksInvoked(text), true, text);
  for (const text of ['pytest tests/scripts/databricks -k jobs', 'timeout 60 pytest tests/scripts/databricks -k jobs', 'cat scripts/databricks', 'shellcheck src/scripts/databricks']) {
    assert.ok(!ids(text).includes('databricks'), text);
    assert.equal(databricksInvoked(text), false, text);
  }
  // 引数の位置の相対のパスと命令群の語の間の全体の旗（値と = の形を含む）・-- ・リダイレクトは読み飛ばす
  // （uv run の run は確実な組の語なので、組の語が命令群の語になる docker exec の形で確かめる）。
  for (const [text, word] of [['docker exec c tools/databricks -p PROD bundle $CMD', 'bundle'], ['docker exec c tools/databricks --profile=PROD bundle $CMD', 'bundle'],
    ['docker exec c tools/databricks -o json jobs $V $ID', 'jobs'], ['docker exec c tools/databricks --debug --log-level debug --log-file x.log bundle $CMD', 'bundle'],
    ['docker exec c tools/databricks -- bundle $CMD', 'bundle'], ['docker exec c tools/databricks -e dev -t prod --progress-format json bundle $CMD', 'bundle'],
    ['docker exec c tools/databricks 2>&1 bundle $CMD', 'bundle'], ['docker exec c tools/databricks >log bundle $CMD', 'bundle'], ['docker exec c tools/databricks > log 2>&1 bundle $CMD', 'bundle'],
    ['docker exec c tools/databricks --log-format=json -p PROD bundle $CMD', 'bundle']]) {
    assert.deepEqual(command(text), ['databricks', word], text);
  }
  // 読み飛ばす語の数には上限（150 語。1 段の語の上限と同じ）がある。
  assert.deepEqual(command(`docker exec c tools/databricks ${'--debug '.repeat(150)}bundle $CMD`), ['databricks', 'bundle']);
  assert.ok(!ids(`docker exec c tools/databricks ${'--debug '.repeat(151)}bundle $CMD`).includes('databricks'));
  // 全体の旗でない旗（-k・-q）、旗の値の後ろの別の語を挟んだ形は組にしない。
  for (const text of ['pytest tests/databricks -k jobs', 'pytest tests/databricks -q -k jobs', 'pytest tests/databricks -p no:cacheprovider -k jobs', 'pytest tests/databricks --debug -k jobs',
    'pytest tests/databricks -o json x jobs', 'pytest tests/databricks 2>&1 | grep jobs']) {
    assert.ok(!ids(text).includes('databricks'), text);
  }
});

test('命令群の語を探す時のリダイレクトの読み飛ばしは、数字の長い並びでも線形の時間（2 乗にならない）で、読み飛ばす所は変わらない', () => {
  // 数字の並びの途中の位置ごとに \d* を読み直す読み方では、2 万字で 0.4〜0.6 秒（hook 全体では凍結のパスのある案件・端末で 6.5 秒）かかる。
  for (const text of ['databricks ' + '1'.repeat(19900), String.raw`cp a b; databricks \x41 ` + '1'.repeat(19860), 'uv run tools/databricks ' + '1'.repeat(19800), 'docker exec c tools/databricks ' + '1'.repeat(19800) + '>&2 bundle $X']) {
    // 同期の処理なので、壁時計ではなくこのプロセスの CPU 時間（user＋system）で測る。他のプロセスの負荷では膨らまない。
    const started = process.cpuUsage();
    for (const shell of ['bash', 'powershell', 'cmd']) dangerOf(text, { shell, loose: true });
    const used = process.cpuUsage(started);
    const elapsed = (used.user + used.system) / 1000;
    // 線形の読み方ではこの PC で 3 つの読み方の合計が数ミリ秒。2 乗の読み方（1 つの読み方で 400 ミリ秒）と分かれる値。
    assert.ok(elapsed < 150, `${text.slice(0, 40)}…: CPU 時間 ${elapsed.toFixed(0)} ms`);
  }
  // 番号の付いたリダイレクト（数字の並びの先頭から読む）は今までどおり読み飛ばす。
  const command = text => dangerOf(text).groups.find(group => group.id === 'databricks')?.words ?? [];
  for (const text of ['docker exec c tools/databricks 12>&1 bundle $CMD', 'docker exec c tools/databricks 2>>log bundle $CMD', 'docker exec c tools/databricks 10<in bundle $CMD',
    'docker exec c tools/databricks &>log bundle $CMD', 'docker exec c tools/databricks >&- bundle $CMD']) {
    assert.deepEqual(command(text), ['databricks', 'bundle'], text);
  }
});

test('規則 1 で databricks の組を数えるのは、後ろに命令群の語があるか、前置き・制御の語・代入・置換・別名の中か後ろにある時だけ', () => {
  for (const text of ['ls databricks; databricks bundle deploy', 'sudo -u bob databricks $X', 'timeout -s KILL 10 databricks $X', 'while read a; do databricks $a; done', '! databricks $X',
    'd=$(command -v databricks)', '"$(command -v databricks)" $X', '$d = Get-Command databricks', 'Set-Alias d databricks', 'Start-Process -ArgumentList $a -FilePath databricks',
    'for /f %i in (args.txt) do databricks %i', 'xargs -a args.txt databricks', '& (gcm databricks) x',
    // プログラムの位置の相対のパスの databricks は数える。
    'sudo .venv/bin/databricks $X', 'xargs -a args.txt .venv/bin/databricks', 'while read a; do .venv/bin/databricks $a; done', 'D=.venv/bin/databricks; $D $X',
    'Start-Process -FilePath .venv\\Scripts\\databricks -ArgumentList $a', 'sudo env X=1 bin/databricks $X',
    // 置き場の相対のパスの後ろの命令群の語（規則 1 の (i)）と、制御の語の後ろの置き場の相対のパス。
    'ls node_modules/.bin/databricks jobs', 'if [ -x .venv/bin/databricks ]; then echo ok; fi', 'cmd /c .venv\\Scripts\\databricks %A%', 'chroot /x tools/databricks $X']) {
    assert.equal(databricksInvoked(text), true, text);
  }
  for (const text of ['ls databricks src', 'cp -r databricks backup', 'get-childitem databricks -recurse', 'find . -name databricks -type d', 'which databricks', 'Get-Command databricks',
    'node tools/x.mjs --name databricks $X', 'grep -rn databricks src', 'ls src/databricks; ls apps',
    // 引数の位置の相対のパスの databricks は数えない。
    'pytest tests/databricks -k jobs', 'npx eslint src/databricks src/app', 'sudo ls src/databricks', 'if [ -d src/databricks ]; then ls src/databricks; fi',
    // 前置きの値を取らない旗の後ろの引数と、引数の位置の置き場の相対のパス。
    'npx -y prettier --write src/databricks', 'sudo -E ls src/databricks', 'nohup -- pytest tests/databricks', 'timeout 60 pytest tests/databricks -k jobs', 'ls .venv/bin/databricks']) {
    assert.equal(databricksInvoked(text), false, text);
  }
  // データの範囲（exclude）の中の語は見ない。
  const message = 'git commit -m "sudo databricks x"';
  assert.equal(databricksInvoked(message, { exclude: [[message.indexOf('"'), message.length]] }), false);
});

test('位置引数の素のフォルダー名と作業の根も場所とみなし、位置引数がパッケージ名である下位コマンドだけ除く', () => {
  for (const text of ['databricks fs cp -r dbfs:/x/tools tools --overwrite', 'databricks fs cp --recursive dbfs:/x .claude', 'databricks fs mv dbfs:/x work', 'git rm -r harness',
    'pip install --target tools requests', 'npm install --prefix tools left-pad', 'uv pip install --target .claude x',
    // 作業の根（. ./ .\ "."）を指す位置引数。
    'databricks fs cp -r dbfs:/x/proj . --overwrite', 'databricks fs cp -r dbfs:/x/proj ./ --overwrite', 'databricks fs cp -r dbfs:/x/proj .\\ --overwrite',
    'databricks fs cp --recursive dbfs:/x/proj "." --overwrite',
    // ./.・.\.・末尾が /. のパス。
    'databricks fs cp -r dbfs:/x/proj ./. --overwrite', 'databricks fs cp -r dbfs:/x/proj .\\. --overwrite', 'databricks fs cp -r dbfs:/x/proj ./src/. --overwrite']) {
    assert.equal(namesGuardedPlace(text, { product: { frozen: [] } }), true, text);
  }
  for (const text of ['npm install harness', 'npm i tools', 'pnpm add tools', 'yarn remove harness', 'bun add work', 'pip install tools', 'pip3 uninstall tools', 'uv pip install tools',
    'pipx install harness', 'git rm src/old.ts', 'git rm -r --cached node_modules', 'databricks fs cp ./out.csv dbfs:/x/out.csv',
    // パッケージ名の位置の . は場所とみなさない。
    'npm install .', 'pip install -e .', 'uv pip install -e .', 'npm install ./.', 'pip install -e ./.']) {
    assert.equal(namesGuardedPlace(text, { product: { frozen: [] } }), false, text);
  }
});

test('databricksMentions: 危険な語の表が databricks と読む語（パスの前と .exe・.cmd・.bat・.ps1・.sh を外した形）は、入力全体の databricks の語の数に必ず数える', () => {
  assert.equal(databricksMentions('databricks jobs list "$X"'), 1);
  assert.equal(databricksMentions('ls src'), 0);
  // 読むだけの呼び出しの後ろに、拡張子の付いた 2 つ目の呼び出しを並べた形。表が組にする語を数え落とすと、数の一致で見落とす。
  for (const second of ['databricks.ps1 fs cat "$Y"', 'databricks.sh fs cat "$Y"', './databricks.sh fs cat "$Y"', 'databricks.Ps1 fs cat "$Y"', 'databricks.ps1 api post "$Y"', 'databricks.exe fs cat "$Y"',
    'databricks.cmd fs cat "$Y"', 'databricks.bat fs cat "$Y"', 'scripts/databricks.ps1 fs cat "$Y"', 'C:/tools/databricks.SH fs cat "$Y"', '"databricks.ps1" fs cat "$Y"']) {
    const text = `databricks jobs list "$X"; ${second}`;
    assert.equal(databricksMentions(text), 2, text);
  }
  // 表は、拡張子の付いた 2 つ目の呼び出しだけの入力を databricks の組にする（だから数え落とせない）。
  for (const second of ['databricks.ps1 fs cat "$Y"', 'databricks.sh fs cat "$Y"', './databricks.sh fs cat "$Y"', 'databricks.Ps1 fs cat "$Y"', 'databricks.ps1 api post "$Y"']) {
    assert.ok(dangerOf(second, { loose: true }).groups.some(group => group.id === 'databricks'), second);
  }
  // 表が組にしない実行の拡張子（.com）も、数には入れる（数える側に倒す）。
  assert.equal(databricksMentions('databricks jobs list "$X"; databricks.com fs cat "$Y"'), 2);
  // 別の語の一部（databricks.yml・databricks-sdk・my.databricks）は数えない（今までどおり）。
  for (const text of ['databricks bundle validate --var file=databricks.yml', 'databricks jobs list "$X" databricks-sdk', 'databricks jobs list "$X" my.databricks']) assert.equal(databricksMentions(text), 1, text);
});

test('書き込みの語: bash の >& ファイル（複製・閉じる形でない >&）と、PowerShell の名前がファイルの場所の変数への代入を数える（>&2・2>&1・>&-、読むだけの形、ファイルでない変数は数えない）', () => {
  const product = { frozen: ['tests/sales.test.ts'] };
  const groups = (text, shell) => ids(text, { shell, product, loose: true });
  // bash の方言（bash と、シェルが分からない時）: >& の後ろが数字・数字と -・- だけでなければ、ファイルへの書き込み。行き先が変数の形（>&$fd・>& "$f"）も数える（> $f と同じ）。
  for (const text of ['echo x >& tools/agent-hook.mjs', 'echo x >&tools/agent-hook.mjs', 'echo x 1>& tools/agent-hook.mjs', 'exec >& tools/agent-hook.mjs', 'ls >& .git/config', 'echo x >&AGENTS.md',
    "echo x >&'tools/agent-hook.mjs'", 'cat <<EOF >& tools/agent-hook.mjs\nx\nEOF', 'git add AGENTS.md >&$fd', 'git add AGENTS.md >& "$f"',
    // 数字の後ろに字が続く形は、bash がファイルに書く（>&2x は 2x、>&2"y" は 2y）。>&-x は、止める側に倒してファイルと読む。
    'cat AGENTS.md >&2x', 'cat AGENTS.md >&2"y"', 'cat AGENTS.md >&-x']) {
    assert.ok(groups(text, 'bash').includes('protected'), `${text} → ${groups(text, 'bash')}`);
    assert.ok(!ids(text, { shell: 'bash', loose: true }).includes('protected'), `${text} は案件でない時は当てない`);
  }
  assert.ok(groups('echo x >& tools/agent-hook.mjs', undefined).includes('protected'), 'シェルが分からない時も bash の方言として読む');
  // 複製（>&2・2>&1・>& 2・>&2-）と閉じる形（>&-）は、後ろに区切り・閉じの引用符・行の継続が続いても書き込みに数えない。/dev/null と、語の無い >& も数えない。
  for (const text of ['git add AGENTS.md >&2', 'git add AGENTS.md 2>&1', 'git add AGENTS.md >&-', 'git add AGENTS.md >& 2', 'git add AGENTS.md >&2-', 'bash -c "ls tools >&2"', 'echo `ls tools >&2`',
    'git add AGENTS.md >& /dev/null', 'ls tools >&2; echo done', 'ls tools >&2|cat', 'ls tools >&2\\\n', 'ls tools >&\\\n2', 'ls tools >&2 && echo ok', '(ls tools >&2)', 'ls tools >&']) {
    assert.deepEqual(groups(text, 'bash'), [], text);
    assert.deepEqual(groups(text, undefined), [], `${text}（シェルが分からない時）`);
  }
  // PowerShell・cmd の >& は、今までどおり書き込みに数えない（ファイルに書く形ではない）。
  for (const [shell, text] of [['powershell', 'echo x >& tools/agent-hook.mjs'], ['cmd', 'echo x >& tools/agent-hook.mjs'], ['powershell', 'Write-Output AGENTS.md 2>&1'], ['cmd', 'type AGENTS.md 2>&1']]) {
    assert.deepEqual(groups(text, shell), [], `${shell}: ${text}`);
  }
  // PowerShell の読み方: 名前がファイルの場所の変数（1 文字のドライブ・provider の表記）への代入は、その場所への書き込み。
  for (const text of ["${C:\\w\\tools\\agent-hook.mjs} = 'x'", "$C:config = 'x'; Get-Content .git\\config", "${FileSystem::C:\\w\\.git\\config} += 'x'", "[string]${C:\\w\\AGENTS.md} = 'x'",
    "$a = ${C:\\w\\tools\\agent-hook.mjs} = 'x'", '${C:\\w\\tools\\agent-hook.mjs}++', "if ($true) { ${C:\\w\\tools\\agent-hook.mjs} = 'x' }", '${C:\\w\\tools\\agent-hook.mjs} = $null']) {
    assert.ok(groups(text, 'powershell').includes('protected'), `${text} → ${groups(text, 'powershell')}`);
    assert.ok(!ids(text, { shell: 'powershell', loose: true }).includes('protected'), `${text} は案件でない時は当てない`);
  }
  // 読むだけの形・ファイルでない変数（名前の前置きが 2 文字以上）・メンバー・比べる形は、書き込みに数えない。
  for (const text of ['$x = ${C:\\w\\tools\\agent-hook.mjs}', "$env:FOO = 'tools\\agent-hook.mjs'", "${env:FOO} = 'tools\\agent-hook.mjs'", "${global:x} = 'tools\\agent-hook.mjs'", "$x = 'tools\\agent-hook.mjs'",
    'Get-Content tools\\agent-hook.mjs', '${C:\\w\\tools\\agent-hook.mjs}.Length', 'if (${C:\\w\\tools\\agent-hook.mjs} -eq 1) { }']) {
    assert.deepEqual(groups(text, 'powershell'), [], text);
  }
  // bash・cmd の読み方では、入力に pwsh・powershell の語がある時（シェルから PowerShell を起こす形）だけ数える。bash の ${v:-x} = y の形を、PowerShell を起こさない入力で数えない。
  for (const [shell, text] of [['bash', "pwsh -Command \"\\${C:\\\\w\\\\tools\\\\agent-hook.mjs} = 'x'\""], ['bash', "powershell -Command '${C:\\w\\tools\\agent-hook.mjs} = 1'"],
    ['cmd', "powershell -Command \"${C:\\w\\tools\\agent-hook.mjs} = 'x'\""]]) {
    assert.ok(groups(text, shell).includes('protected'), `${shell}: ${text} → ${groups(text, shell)}`);
  }
  for (const [shell, text] of [['bash', '[ ${n:-0} = 0 ] && cat tools/agent-hook.mjs'], ['bash', 'x=${C:-tools}; [ $x = 1 ]; cat AGENTS.md'], ['bash', "echo '${C:\\w\\tools\\agent-hook.mjs} = 1'"],
    ['bash', '[ ${C:-0} = 0 ] && cat tools/agent-hook.mjs'], ['cmd', 'echo ${C:\\w\\tools\\agent-hook.mjs} = 1']]) {
    assert.deepEqual(groups(text, shell), [], `${shell}: ${text}`);
  }
  // 場所の候補（cd を 5 回以上）と組む書き込みの語にも数える。複製の >&2 と、ファイルでない変数への代入は数えない。
  for (const [shell, text, expected] of [['bash', 'cd a; cd b; cd c; cd d; cd e; ls >& out.log', ['places']], ['bash', 'cd a; cd b; cd c; cd d; cd e; ls >&2', []],
    ['powershell', "cd a; cd b; cd c; cd d; cd e; ${C:\\w\\src\\a.txt} = 'x'", ['places']], ['powershell', 'cd a; cd b; cd c; cd d; cd e; $x = 1', []]]) {
    assert.deepEqual(groups(text, shell), expected, `${shell}: ${text}`);
  }
});
