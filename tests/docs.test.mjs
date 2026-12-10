import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createDocsServer } from "../tools/docs-server.mjs";
import { validateSchema } from "../tools/lib/schema.mjs";
import { isHarnessSource } from "../tools/lib/project-presence.mjs";
import { judgeMeasurements, CHECKS } from "../harness/templates/ui-measure/measure.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// harness/skills の skill のフォルダーの名前。更新は配布から外れた skill のファイルだけを消して空のフォルダーを残すので、
// 空のフォルダーは skill に数えない。中身があって SKILL.md が無いフォルダーは数える（照合で見つける）。
async function skillDirectories(base = root) {
  const names = [];
  for (const entry of await readdir(join(base, "harness/skills"), { withFileTypes: true })) {
    if (entry.isDirectory() && (await readdir(join(base, "harness/skills", entry.name))).length) names.push(entry.name);
  }
  return names.sort();
}
test("skill のフォルダーの数え方: 更新で残った空のフォルダーは数えず、SKILL.md の無い中身のあるフォルダーは数える", async () => {
  const temporary = await mkdtemp(join(await realpath(tmpdir()), "skill-directories-"));
  try {
    await mkdir(join(temporary, "harness/skills/kept"), { recursive: true }); await writeFile(join(temporary, "harness/skills/kept/SKILL.md"), "x\n");
    await mkdir(join(temporary, "harness/skills/emptied"), { recursive: true });
    await mkdir(join(temporary, "harness/skills/broken"), { recursive: true }); await writeFile(join(temporary, "harness/skills/broken/notes.md"), "x\n");
    await writeFile(join(temporary, "harness/skills/README.md"), "x\n");
    assert.deepEqual(await skillDirectories(temporary), ["broken", "kept"]);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});
test("Japanese response defaults are explicit in every provider entry point", async () => {
  for (const path of ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"]) {
    const text = await readFile(join(root, path), "utf8");
    for (const phrase of ["回答・進捗報告・質問・レビュー・人向け文書は日本語", "利用者が明示的に別言語を指定した出力", "コード・コマンド・パス・API名・ログ・引用は原文", "英語の資料やツール出力"]) {
      assert.ok(text.includes(phrase), `${path}: ${phrase}`);
    }
  }
});

test("reader guides do not prescribe repository visibility or a mandatory editor", async () => {
  // README.md は案件の持ち物（create-project が案件用の文に置き換え、更新でも上書きしない）。
  // 案件（setup 前も含む）では、配布で上書きされる手引きだけを確かめる。
  const guides = await isHarnessSource(root) ? ["README.md", "docs/site/index.html", "docs/USAGE.md"] : ["docs/site/index.html", "docs/USAGE.md"];
  for (const path of guides) {
    const text = await readFile(join(root, path), "utf8");
    assert.doesNotMatch(text, /非公開Template repository|private template|世界最高|<strong>VS Code<\/strong>|その後はVS Codeで|VS Codeで目的を/);
    assert.match(text, /developer\.html/);
    assert.match(text, /Claude Code/);
    assert.match(text, /GitHub Copilot/);
  }
});

test("README の冒頭に、取得・案件の作成・更新の 3 段と置き換える値の名前がある", async (t) => {
  // README.md は案件の持ち物（案件には固定文の README が置かれる）。開発元のときだけ確かめる。
  if (!await isHarnessSource(root)) return t.skip("README は案件の持ち物なので、開発元だけで確かめる");
  const readme = await readFile(join(root, "README.md"), "utf8");
  // 「まず使う」の節の中（次の「## 」の見出しの手前まで）にあること。
  const start = readme.split(/^## まず使う$/m)[1]?.split(/^## /m)[0] ?? "";
  assert.ok(start, "README に「## まず使う」の節がある");
  // ハーネスのフォルダーでは開発しないこと、案件は別のフォルダーに作ることを、節より前に書く。
  const intro = readme.split(/^## まず使う$/m)[0];
  assert.match(intro, /ハーネスのフォルダーでは開発しません/);
  assert.match(intro, /案件は[^\n]*別のフォルダーに作/);
  // 置き換える値は名前で意味が分かる形で、表に「名前／何か／例」がある。
  assert.match(start, /^\| 名前 \| 何か \| 例 \|$/m);
  for (const name of ["<配布用のリポジトリの URL>", "<ハーネスを置くフォルダー>", "<案件を作るフォルダー>", "<案件名>"]) assert.match(start, new RegExp(`^\\| \`${name}\` \\|`, "m"), name);
  // new-project は無い親のフォルダーを作るので、表の <案件を作るフォルダー> の行にそう書く（親が先に要るように読める文を書かない）。
  const targetRow = start.match(/^\| `<案件を作るフォルダー>` \|[^\n]*$/m)?.[0] ?? "";
  assert.ok(targetRow.includes("親のフォルダーが無ければ作ります"), `表の <案件を作るフォルダー> の行: ${targetRow}`);
  assert.doesNotMatch(targetRow, /親のフォルダーはあってよい|親のフォルダーは先にある/);
  assert.match(start, /`<…>` は置き換えてから貼って[^\n]*PowerShell・bash でエラー/);
  // ① 取得、② 作成、③ 更新の順に並ぶ。
  const steps = ["### ① ハーネスを取得する", "### ② 案件を作る", "### ③ ハーネスを更新して各案件に適用する"].map((heading) => start.indexOf(heading));
  assert.ok(steps.every((index) => index > 0) && steps[0] < steps[1] && steps[1] < steps[2], `3 段の見出しの位置: ${steps}`);
  const [clone, create, update] = [start.slice(steps[0], steps[1]), start.slice(steps[1], steps[2]), start.slice(steps[2])];
  assert.ok(clone.includes("git clone <配布用のリポジトリの URL> <ハーネスを置くフォルダー>"), "① clone の URL は置き換えの記号で示す");
  assert.ok(create.includes("node <ハーネスを置くフォルダー>/tools/new-project.mjs --target <案件を作るフォルダー>"), "② new-project の 1 行");
  assert.ok(update.includes("git pull"), "③ ハーネスを置くフォルダーで git pull");
  assert.ok(update.includes("node tools/update-harness.mjs plan --source <ハーネスを置くフォルダー>"), "③ 案件で plan");
  assert.ok(update.includes("node tools/update-harness.mjs apply --plan .harness/updates/<計画のファイル名>.json --yes"), "③ 案件で apply");
  // 例外: 0.15.0 以前の案件は、取得したハーネスの実行器を --target で案件に向ける（0.16.0 で管理対象の試験が増えたため。版を出すたびに、README の例外の版と合わせてここを直す）。
  assert.match(update, /0\.15\.0以前/);
  assert.ok(update.includes("node <ハーネスを置くフォルダー>/tools/update-harness.mjs plan --source <ハーネスを置くフォルダー> --target <案件のフォルダー>"), "③ 例外の plan");
  assert.ok(update.includes("node <ハーネスを置くフォルダー>/tools/update-harness.mjs apply --plan .harness/updates/<計画のファイル名>.json --yes --target <案件のフォルダー>"), "③ 例外の apply");
  assert.ok(update.includes("](docs/harness/operations/SAFE_LOCAL_UPDATE.md#エージェントが実行するコマンド)"), "③ 安全な更新手順の該当の節へのリンク");
  // 基本コマンドは案件のフォルダーで打つ。
  assert.match(readme.split(/^## 基本コマンド$/m)[1] ?? "", /^どれも\*\*案件のフォルダーで\*\*打ちます/m);
  // コマンド一覧に new-project の節がある。
  const cli = await readFile(join(root, "docs/harness/operations/CLI_REFERENCE.md"), "utf8");
  const section = cli.split(/^## 案件を作る（new-project\.mjs）$/m)[1]?.split(/^## /m)[0] ?? "";
  assert.ok(section.includes("node <ハーネスを置くフォルダー>/tools/new-project.mjs --target <案件を作るフォルダー> [--name <案件名>]"), "CLI_REFERENCE の new-project の書き方");
  assert.match(section, /終了コード: 0[^\n]*2（停止）/);
});

test("配布する中身と配布用の README に、ハーネス自身のリポジトリを指す GitHub の URL（アカウント・組織の名前入り）を書かない", async (t) => {
  // 配布版は個人のアカウント以外（organization など）のリポジトリにも置くので、取得先は置き換えの記号 <配布用のリポジトリの URL> で示す。
  // 対象は git の追跡ファイルのうち配布の管理対象（harnessManagedPath）と、配布の木の README.md の正本 development/distribution/README.md。
  // この試験のファイル自身も管理対象なので、当たる文字列をそのまま書かず、部品をつないで正規表現を作る。
  if (!await isHarnessSource(root)) return t.skip("配布の管理対象の一覧は開発元・配布版で確かめる");
  const { spawnSync } = await import("node:child_process");
  const { harnessManagedPath } = await import("../tools/lib/distribution.mjs");
  const listed = spawnSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" });
  if (listed.status !== 0) return t.skip(`git の追跡ファイルを一覧できない: ${listed.stderr}`);
  const files = listed.stdout.split("\0").filter((path) => path && (harnessManagedPath(path) || path === "development/distribution/README.md"));
  assert.ok(files.length > 0, "配布の管理対象の追跡ファイルがある");
  const repositoryUrl = new RegExp(["github", "\\.com[/:][^/\\s]+/", "databricks", "-dev-harness"].join(""));
  const found = [];
  for (const path of files) {
    let bytes;
    try { bytes = await readFile(join(root, path)); } catch { continue; }
    if (bytes.includes(0)) continue;
    const lines = bytes.toString("utf8").split(/\r?\n/);
    lines.forEach((line, index) => { if (repositoryUrl.test(line)) found.push(`${path}:${index + 1}`); });
  }
  assert.deepEqual(found, [], "取得先は <配布用のリポジトリの URL> で示す");
});

test("developer guide explains real workflows and has valid cross-page links and accessible comparisons", async () => {
  const server = createDocsServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}/site/developer.html`;
  try {
    const response = await fetch(base);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /<html lang="ja">/);
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(ids.length, new Set(ids).size);
    for (const id of ["principles", "components", "hooks", "workflow", "artifacts", "knowledge", "comparison", "evidence", "sources"]) assert.ok(ids.includes(id), id);
    const skills = ["orchestrate-work", "define-work", "mock-ui", "build-work", "review-work", "release-work", "investigate-work", "improve-harness", "update-harness"];
    assert.deepEqual(await skillDirectories(), [...skills].sort(), "配る skill の一覧と画面の一覧を合わせる");
    for (const skill of skills) assert.ok(html.includes(skill), skill);
    // ハーネスの公開の手順は開発元だけにあり、skill として配らない。
    assert.ok(!html.includes("publish-harness"), "配る画面に公開の skill を載せない");
    assert.match(html, new RegExp(`Skillが${skills.length}個`), "skill の個数の説明が一覧と合う");
    assert.match(html, /work\/project\.json/);
    assert.match(html, /work\/tasks\//);
    assert.match(html, /work\/evidence\//);
    assert.match(html, /未検証/);
    const comparison = html.split('id="comparison"')[1].split('</section>')[0];
    assert.ok((comparison.match(/<tr>/g) ?? []).length >= 9);
    assert.match(comparison, /<caption>/);
    assert.match(comparison, /scope="col"/);
    assert.match(comparison, /tabindex="0"/);
    for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      const url = new URL(match[1], base);
      if (url.origin !== new URL(base).origin) { assert.equal(url.protocol, "https:"); continue; }
      const target = await fetch(url);
      assert.equal(target.status, 200, url.href);
      if (url.hash) assert.ok((await target.text()).includes(`id="${decodeURIComponent(url.hash.slice(1))}"`), url.href);
    }
  } finally { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
});

test("guide serves locally with working links, CSP and no workspace-file exposure", async () => {
  const server = createDocsServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${base}/site/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-security-policy"), /script-src 'self'/);
    const html = await response.text();
    assert.match(html, /<html lang="ja">/);
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(ids.length, new Set(ids).size);
    for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      if (match[1].startsWith("#")) assert.ok(ids.includes(match[1].slice(1)), match[1]);
      else if (!match[1].startsWith("https:")) assert.equal((await fetch(new URL(match[1], `${base}/site/`))).status, 200, match[1]);
    }
    assert.equal((await fetch(`${base}/.env`)).status, 404);
    assert.equal((await fetch(`${base}/%2e%2e%2fpackage.json`)).status, 404);
    assert.equal((await fetch(`${base}/site/`, { method: "POST" })).status, 405);
  } finally { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
});

test("durable schema validator rejects malformed states and unsupported assertion vocabulary", async () => {
  const schema = JSON.parse(await readFile(join(root, "harness/schemas/loop.schema.json"), "utf8"));
  assert.ok(validateSchema(schema, {}).some((e) => e.includes("missing")));
  assert.ok(validateSchema({ type: "integer", minimum: 1 }, 0).length);
  assert.ok(validateSchema({ type: "object", additionalProperties: false }, { unknown: 1 }).length);
  assert.ok(validateSchema({ anyOf: [] }, {}).some((e) => e.includes("unsupported")));
  assert.deepEqual(validateSchema({ type: ["number", "null"], exclusiveMinimum: 0 }, null), []);
  assert.ok(validateSchema({ type: "string", format: "date-time" }, "not-a-date").length);
});

const walkthroughPath = "docs/harness/operations/SETUP_WALKTHROUGH.md";
async function onboardingSources() {
  const [guide, html, cli, shell, powershell] = await Promise.all([
    walkthroughPath, "docs/site/index.html", "tools/harness.mjs", "scripts/setup.sh", "scripts/setup.ps1",
  ].map((path) => readFile(join(root, path), "utf8")));
  return { guide, html, cli, shell, powershell };
}

test("onboarding distinguishes source, generated project, script-owned root and incomplete application setup", async () => {
  const { guide, html, shell, powershell, cli } = await onboardingSources();
  assert.match(guide, /別の未作成フォルダーへ生成/);
  assert.match(guide, /生成先内のsetup/);
  assert.match(guide, /既存案件は再生成せず/);
  assert.match(cli, /await assertSetupEntry\(root\)/);
  assert.match(shell, /create-project\.mjs" check-setup/);
  assert.match(powershell, /create-project\.mjs"\) check-setup/);
  assert.match(shell, /node "\$REPOSITORY_ROOT\/tools\/harness\.mjs" setup/);
  assert.match(powershell, /Join-Path \$PSScriptRoot "\.\."/);
  const setupBody = cli.slice(cli.indexOf("async function setup(options)"), cli.indexOf("async function sessionRecords()"));
  assert.doesNotMatch(setupBody, /npm (?:ci|install)|apps.*init/);
  for (const document of [guide, html]) {
    assert.match(document, /npm ci/);
    assert.match(document, /アプリ.*依存/);
    assert.match(document, /(?:導入|インストール)しません/);
    assert.match(document, /Claude Code/);
    assert.match(document, /GitHub Copilot/);
  }
});

test("onboarding JSON examples match between Markdown and HTML and contain declared Bundle variables", async () => {
  const { guide, html, cli } = await onboardingSources();
  const markdownExample = JSON.parse(guide.match(/```json\s*([\s\S]*?)```/)[1]);
  const htmlExample = JSON.parse(html.match(/<pre class="setup-example"><code>(\{[\s\S]*?\})<\/code>/)[1]);
  assert.deepEqual(htmlExample, markdownExample);
  assert.deepEqual(Object.keys(markdownExample).sort(), ["catalog", "dev_suffix", "schema", "team_root"]);
  const variables = cli.slice(cli.indexOf("variables:\n"), cli.indexOf("targets:\n"));
  for (const key of Object.keys(markdownExample)) assert.match(variables, new RegExp(`\\n  ${key}:`));
  for (const document of [guide, html]) {
    assert.ok(document.includes(".databricks/bundle/dev/variable-overrides.json"));
    assert.match(document, /自動読込/);
    assert.match(document, /自動継承/);
  }
  // .gitignore は案件の持ち物。案件では create-project が置く既定の写し（harness/project-bootstrap.json）を確かめる。
  const gitignore = await isHarnessSource(root)
    ? await readFile(join(root, ".gitignore"), "utf8")
    : JSON.parse(await readFile(join(root, "harness/project-bootstrap.json"), "utf8")).files[".gitignore"];
  assert.match(gitignore, /^\.databricks\/$/m);
});

test("onboarding setup examples use origin-only hosts, consistent explicit profiles and installed-agent defaults", async () => {
  const { guide, html } = await onboardingSources();
  const commands = (text) => [...text.matchAll(/(?:\.\\scripts\\(?:setup|new-project)\.ps1|bash scripts\/setup\.sh)[^\n<]*/g)].map((match) => match[0]);
  const markdownCommands = commands(guide);
  const htmlCommands = commands(html);
  assert.equal(markdownCommands.length, 2);
  assert.deepEqual(htmlCommands, markdownCommands);
  for (const command of markdownCommands) {
    const host = command.match(/(?:-HostUrl|--host) (\S+)/)[1];
    assert.equal(new URL(host).origin, host);
    assert.equal(host, "https://your-workspace.example.invalid");
    const profile = command.match(/(?:-Profile|--profile) (\S+)/)[1];
    assert.equal(profile, "harness-dev");
    assert.doesNotMatch(command, /DEFAULT|-InstallExtensions/);
  }
});

test("onboarding keeps dev isolation explicit and includes no deployment or resource-creation commands", async () => {
  const { guide, html, cli } = await onboardingSources();
  assert.ok(cli.includes("root_path: /Workspace/Users/"));
  assert.ok(cli.includes("root_path: \\${var.team_root}/\\${bundle.name}/\\${bundle.target}"));
  assert.ok(guide.includes("root_path: ${var.team_root}/${bundle.name}/${bundle.target}/${var.dev_suffix}"));
  for (const document of [guide, html]) {
    assert.match(document, /dev.*配置先.*変わりません/);
    assert.match(document, /非商用/);
    assert.match(document, /service principal/);
    assert.match(document, /Connection Details/);
  }
  const executableExamples = [...guide.matchAll(/```(?:text|powershell|bash)\s*([\s\S]*?)```/g)].map((m) => m[1]).join("\n");
  assert.doesNotMatch(executableExamples, /databricks (?:bundle (?:deploy|run|destroy)|(?:apps|schemas|catalogs|warehouses) create)/);
  assert.doesNotMatch(executableExamples, /DATABRICKS_TOKEN|--token|--debug/);
});

test("guide copy button copies the complete command block, not explanatory inline code", async () => {
  const script = await readFile(join(root, "docs/site/guide.js"), "utf8");
  const command = "Set-Location D:\\projects\\sales-operations\nnpm ci --ignore-scripts";
  let handler, copied;
  const announcement = { textContent: "" };
  const button = {
    parentElement: { querySelector: (selector) => ({ textContent: selector === "pre code" ? command : "gh auth login" }) },
    addEventListener: (event, callback) => { if (event === "click") handler = callback; },
  };
  runInNewContext(script, {
    document: { querySelectorAll: (selector) => selector === ".copy" ? [button] : [], getElementById: () => announcement },
    navigator: { clipboard: { writeText: async (text) => { copied = text; } } },
    window: {},
  });
  await handler();
  assert.equal(copied, command);
  assert.match(announcement.textContent, /コピーしました/);
});

test("update source documents verify identity and version without git", async () => {
  // 更新元は clone でも ZIP 展開でもよい。同一性と版は stamp のハッシュ（harness-publication.mjs check）と plan の source.kind で確かめ、git log では確かめない。
  const verifiedWithoutGit = /`git log`[^\n]*確かめ(?:ない|ません)/;
  for (const path of ["docs/harness/operations/SAFE_LOCAL_UPDATE.md", "harness/skills/update-harness/SKILL.md", ".claude/skills/update-harness/SKILL.md", ".github/skills/update-harness/SKILL.md"]) {
    const text = await readFile(join(root, path), "utf8");
    assert.match(text, /git管理であ(?:る必要はありません|る必要はない)|git管理でなくてよい/, path);
    assert.match(text, /ZIP展開/, path);
    assert.match(text, /`node tools\/harness-publication\.mjs check`[^\n]*`stamp-valid`[^\n]*`version`[^\n]*`manifestSha256`/, path);
    assert.match(text, /`source\.kind`/, path);
    assert.match(text, verifiedWithoutGit, path);
    // git log に言及する行はすべて「確かめない」の文脈。git コマンドの実行を指示しない。
    for (const line of text.split("\n").filter((line) => line.includes("git log"))) assert.match(line, verifiedWithoutGit, `${path}: ${line}`);
  }
  assert.match(await readFile(join(root, "docs/harness/operations/UPDATING_EXISTING_PROJECTS.md"), "utf8"), verifiedWithoutGit);
  // 文書に書いた項目名は、実際の出力に存在するものだけ。
  const publication = await readFile(join(root, "tools/lib/publication.mjs"), "utf8");
  for (const field of ["status:'stamp-valid'", "version:", "manifestSha256:"]) assert.ok(publication.includes(field), field);
  assert.ok((await readFile(join(root, "tools/update-harness.mjs"), "utf8")).includes("source: plan.contract.sourceSelection"));
  const distribution = await readFile(join(root, "tools/lib/distribution.mjs"), "utf8");
  for (const kind of ["source-tree", "stamped-release", "release"]) assert.ok(distribution.includes(`kind = "${kind}"`), kind);
  assert.ok(distribution.includes("sourceSelection: { requested, resolved: release.root, kind"));
});

test("update documents describe the post-update verification report and verify command", async () => {
  // apply の成功後に更新後検査が走り、レポートが案件の work/evidence/harness-updates/<更新 ID>.md と .json に残る。
  // 結果は 3 値（pass / fail / not-run）で、不合格は apply の成功を取り消さず終了コード 3 で区別する。
  // apply 済みの計画からは verify --plan でレポートを作り直せる。
  // 生成物（.claude/skills/・.github/skills/）は統合後に agent-assets:sync で再生成するため、ここでは正本だけを見る。
  for (const path of ["harness/skills/update-harness/SKILL.md", "docs/harness/operations/SAFE_LOCAL_UPDATE.md"]) {
    const text = await readFile(join(root, path), "utf8");
    assert.match(text, /work\/evidence\/harness-updates\//, path);
    assert.match(text, /verify --plan/, path);
    assert.match(text, /不合格[^\n]*(?:取り消さ|取り消し)/, path);
    assert.match(text, /終了コード[^\n]*3/, path);
    assert.match(text, /未確認/, path);
    // hook の起動可否は「起動できた」ことで、実際の Claude Code / Copilot が hook を呼ぶことの保証ではない。
    assert.match(text, /起動[^\n]*保証[^\n]*(?:ではない|ではありません)/, path);
  }
  const updating = await readFile(join(root, "docs/harness/operations/UPDATING_EXISTING_PROJECTS.md"), "utf8");
  assert.match(updating, /work\/evidence\/harness-updates\//);
  assert.match(updating, /verify --plan/);
  const cli = await readFile(join(root, "docs/harness/operations/CLI_REFERENCE.md"), "utf8");
  assert.match(cli, /verify --plan/);
  assert.match(cli, /終了コード[^\n]*3/);
});

test("update documents describe how to commit an applied harness update and what to ask when it is refused", async () => {
  // 更新の commit は、更新が書いたファイルだけを path 指定で stage し、案件の他の変更と混ぜない。
  // hook に止められたら回避しない。権限確認で拒否・保留されたら、利用者に頼むのは判断で、コマンドの写しの実行ではない。
  // 見送られたら未コミットのまま、件数と理由を作業記録に残す。
  const paths = ["harness/skills/update-harness/SKILL.md", ".claude/skills/update-harness/SKILL.md", ".github/skills/update-harness/SKILL.md", "docs/harness/operations/SAFE_LOCAL_UPDATE.md"];
  for (const path of paths) {
    const text = await readFile(join(root, path), "utf8");
    // 範囲: 更新が書いたファイルだけ（レポートの changes の管理ファイルと更新レポート）。backup・計画・導入版の記録は含めない。
    assert.match(text, /更新が書いたファイルだけ/, path);
    assert.match(text, /`changes`[^\n]*`add`[^\n]*`update`[^\n]*`delete`/, path);
    assert.match(text, /`\.harness\/backups\/`[^\n]*含め(?:ない|ません)/, path);
    // path を指定して stage し、一括の stage・commit を使わない。
    assert.match(text, /pathを指定してstage/, path);
    assert.match(text, /`git add --pathspec-from-file=/, path);
    // git が追跡していない削除の path が一覧に残ると、pathspec が一致せず何も stage されない。一覧から除く。
    assert.match(text, /削除のうちgitが追跡していないpath[^\n]*`git ls-files`[^\n]*一覧から除/, path);
    assert.match(text, /`git add -A`[^\n]*`git add \.`[^\n]*`git commit -a`[^\n]*使わ(?:ず|ない|ません)/, path);
    assert.match(text, /未コミット・未追跡の変更と混ぜ(?:ない|ません)/, path);
    assert.match(text, /`git diff --cached --name-only`[^\n]*一致/, path);
    assert.match(text, /メッセージ[^\n]*元版→先版[^\n]*更新ID/, path);
    // 案件が git 管理でなければ commit を提案せず、更新レポートと作業記録で版を残す。
    assert.match(text, /案件が[Gg]it管理でなければcommitは提案せず[^\n]*更新レポートと作業記録で版を残/, path);
    // hook に止められたら回避しない。
    assert.match(text, /hookに止められたら回避し(?:ない|ません)/, path);
    // 権限確認で拒否・保留されたら、材料を示して判断を頼む。コマンドの写しを頼まない。許可の設定を自動で足さない。
    assert.match(text, /権限確認[^\n]*拒否・保留されたら[^\n]*判断/, path);
    assert.match(text, /承認するか見送るか/, path);
    assert.match(text, /コマンドの写しを渡して実行を頼(?:まない|みません)/, path);
    assert.match(text, /許可の設定[^\n]*自動で足(?:さない|しません)/, path);
    // 見送られたら未コミットのまま、件数と理由を作業記録に残す。
    assert.match(text, /見送られたら未コミットのまま[^\n]*件数と理由を作業記録に残/, path);
  }
  const skill = await readFile(join(root, "harness/skills/update-harness/SKILL.md"), "utf8");
  assert.match(skill, /^10\. 更新のcommit/m);
  assert.match(await readFile(join(root, "docs/harness/operations/SAFE_LOCAL_UPDATE.md"), "utf8"), /^## 更新のcommit$/m);
  // 文書に書いた範囲は、実装が書くファイルと案件の .gitignore に合っている。
  const verification = await readFile(join(root, "tools/lib/update-verification.mjs"), "utf8");
  assert.ok(verification.includes('REPORT_DIRECTORY = "work/evidence/harness-updates"'));
  assert.ok(verification.includes('add: paths("add"), update: paths("update"), delete: paths("delete")'));
  const distribution = await readFile(join(root, "tools/lib/distribution.mjs"), "utf8");
  for (const fragment of ['const INSTALLED = ".harness/installed-release.json"', "`.harness/backups/${contract.id}`", "`.harness/updates/${id}.json`"]) assert.ok(distribution.includes(fragment), fragment);
  const ignored = JSON.parse(await readFile(join(root, "harness/project-bootstrap.json"), "utf8")).files[".gitignore"].split("\n");
  for (const entry of [".harness/updates/", ".harness/backups/", ".harness/installed-release.json"]) assert.ok(ignored.includes(entry), entry);
});

test("rules, skills and documentation separate test output from tracked evidence", async () => {
  // テストの出力（画像・trace・レポート・ログ）は test-results/ に出し、証拠として残す時だけ HARNESS_EVIDENCE_DIR で work/evidence/ の下の新しいフォルダーを指定する。
  // 既存の証拠は上書きせず、receipt・承認・UI契約・taskに証拠として指定するのは work/evidence/ のファイルだけにする（決まり。道具はまだ強制しない）。
  // 生成物（.claude/・.github/）は統合後に agent-assets:sync で再生成するため、ここでは正本だけを見る。
  const instructions = JSON.parse(await readFile(join(root, "harness/instructions.json"), "utf8"));
  const product = instructions.rules.find((rule) => rule.id === "product");
  // 規則の適用先は変えない。
  assert.deepEqual(product.paths, ["apps/**", "src/**", "resources/**"]);
  const sources = [["harness/instructions.json (product)", product.body]];
  for (const path of ["docs/harness/operations/DOCUMENTATION_STANDARD.md", "harness/skills/mock-ui/SKILL.md", "harness/skills/build-work/SKILL.md"]) sources.push([path, await readFile(join(root, path), "utf8")]);
  for (const [path, text] of sources) {
    // 1. テストの出力は test-results/ に出す。
    assert.match(text, /test-results\//, path);
    // 2. work/evidence/ へは HARNESS_EVIDENCE_DIR で、実行ごとに別の新しいフォルダーを指定した時だけ書く。
    assert.match(text, /HARNESS_EVIDENCE_DIR[^\n]*work\/evidence\/[^\n]*新しいフォルダー/, path);
    assert.match(text, /新しいフォルダー（日付と内容で名付け、実行ごとに別/, path);
    // 3. 既存の証拠を上書きせず、訂正は新しいファイルで残す。
    assert.match(text, /既存の証拠は上書きせず|既存の証拠は上書きし(?:ない|ません)/, path);
    assert.match(text, /訂正は新しいファイル/, path);
    // 4. 証拠として指定（束縛）させるのは work/evidence/ のファイルだけにし、test-results/ のファイルは指定しない。
    assert.match(text, /receipt・承認・UI契約・taskに証拠として指定する[^\n]*のは\s*`?work\/evidence\/`?\s*のファイルだけにし、\s*`?test-results\/`?\s*のファイルは指定しない/, path);
    // 道具は案件の中のどのパスでも束縛できるので、「束縛するのは work/evidence/ だけ」という事実の書き方はしない。
    assert.doesNotMatch(text, /束縛するのは\s*`?work\/evidence\/`?\s*のファイルだけ/, path);
  }
  // 文書標準は、出力先を返すヘルパーを使えば固定のパスを書かずに済むことに触れる。
  const standard = sources[1][1];
  assert.match(standard, /`tools\/lib\/test-output\.mjs`[^\n]*`testOutputDir/);
  assert.match(standard, /固定のパスを書かず/);
  // 文書標準は、4 の決まりを道具がまだ強制しないことも書く。
  assert.match(standard, /決まりであり、道具はまだ[^\n]*強制しない/);
  // 画面の確認・検証の状態・開発者向けの案内にも、それぞれ test-results/ と work/evidence/ の区別を書く。
  for (const path of ["docs/harness/operations/UI_RUNTIME_FIDELITY.md", "docs/harness/operations/VALIDATION_STATUS.md", "docs/site/developer.html"]) {
    const text = await readFile(join(root, path), "utf8");
    assert.match(text, /test-results\/[^\n]*work\/evidence\/|work\/evidence\/[^\n]*test-results\//, path);
  }
});

test("文書標準と define-work・mock-ui・build-work は設計書の形 2（本文は今の設計・末尾の変更の履歴・役割ごとの図と表）を書く", async () => {
  const standard = await readFile(join(root, "docs/harness/operations/DOCUMENTATION_STANDARD.md"), "utf8");
  // 4種類の記録: 今の仕様は本文を書き換え、末尾の変更の履歴に 1 行。
  assert.match(standard, /^\| 今の仕様（要件・設計） \|[^\n]*本文は今の設計だけ[^\n]*本文を書き換え[^\n]*変更の履歴に 1 行/m);
  // 形 2 の要点: 印・固定の見出し・役割ごとの節と Mermaid の種類・該当なし（理由）。
  for (const phrase of ["doc_format: 2", "`## 変更の履歴`", "| 日付 | 変更の要点 | 理由・判断記録 | 関連ID |", "YYYY-MM-DD", "初版（たたき台）を作成", "確認済みの回答 — 正本の質問台帳", "該当なし（理由）", "Mermaid",
    "`## 業務の流れ`", "`## 処理フロー`", "`## 状態遷移図`", "`## ディシジョンテーブル`", "`## 画面遷移図`", "`## やりとりの流れ`", "`## 構成図`", "`## ER図`",
    "`stateDiagram-v2`", "`sequenceDiagram`", "`erDiagram`", "`subgraph`", "`条件` で始まる列", "`結果` で始まる列"]) assert.ok(standard.includes(phrase), phrase);
  // 図の標準: 表だけでは分かりにくい時に限る、の旧い決まりを置き換え、文法は検査せず、図だけを増やさない。
  assert.doesNotMatch(standard, /図は、表だけでは分かりにくい/);
  assert.match(standard, /Mermaid の文法の正しさ[^\n]*検査しない/);
  assert.match(standard, /図だけを増やさない|図を増やすこと自体を目的にしない/);
  // 書かないもの: 本文の経緯・日付付きの変更メモ・「〜から変更」。
  assert.match(standard, /## 書かないもの\n[\s\S]*?本文に経緯を書かない[^\n]*日付付きの変更メモ[^\n]*「〜から変更」[\s\S]*?\n## 定義に含める内容/);
  // 修正の大きさ: 中・大は書き換えと履歴の 1 行。
  assert.match(standard, /^- 中（[^\n]*書き換え[^\n]*変更の履歴に 1 行/m);
  assert.match(standard, /^- 大（[^\n]*書き換え[^\n]*変更の履歴へ 1 行/m);
  // 形の検査（check が形 2 の違反を失敗・旧形式を警告）と作り直しの手順書への案内。
  assert.match(standard, /`node tools\/harness\.mjs check`[^\n]*形 2 の文書の違反[^\n]*失敗[^\n]*旧形式[^\n]*警告/);
  assert.match(standard, /\]\(DOCUMENT_REFORMAT\.md\)/);
  // 判断の理由は開発元の docs/development/ にあり、案件に配る文書標準からはリンクしない（照合は development-docs.source.test）。
  assert.match(standard, /^## 設計書の形$/m);
  // 作り直しの前提: 承認済みの審判（verdict-contract）に属する凍結中の文書は対象外。次の改修の verdict revise → 要件 → init --reset → --expect-fail → 再承認に合わせる。
  const reformat = await readFile(join(root, "docs/harness/operations/DOCUMENT_REFORMAT.md"), "utf8");
  const premise = reformat.match(/## 前提（作り直しの決まり）\n([\s\S]*?)\n## 手順/)?.[1] ?? "";
  assert.match(premise, /^- 承認済みの審判（`verdict-contract`[^\n]*要件定義・テスト仕様・ベンチマーク・検査ファイル[^\n]*hook が編集を止める[^\n]*凍結中の文書は作り直しの対象から外し[^\n]*`verdict revise` → 要件を直す → `verdict init --reset` → `--expect-fail` → 再承認/m);
  assert.match(premise, /`verdict revise` は人の判断で、エージェントが作り直しのために自分で実行しない/);
  assert.match(premise, /取り消すと審判の再承認と done の task の回し直しが要るため、作り直しだけのために審判を取り消さない/);
  assert.match(reformat, /^6\. 承認のやり直し。[^\n]*審判の承認（`verdict-contract`）はここに含めない（凍結中の文書は作り直していないため）/m);
  // 機能設計・画面設計・外部IF（凍結の対象外）は作り直してよく、intake approve は内容の変わらない要件定義・ベンチマークを書き換えないので審判は drift にならない。
  // 審判が承認済みの間は、要件定義・ベンチマークの本文が変わる intake approve と intake answer は拒否される。
  assert.match(premise, /機能設計・画面設計・外部IF（凍結の対象外）は、審判が承認済みでも作り直してよい/);
  assert.match(premise, /`intake approve` は、内容の変わらない要件定義・ベンチマークを書き換えないので、審判は drift にならない[^\n]*本文が変わる `intake approve` と `intake answer` は拒否される/);
  assert.match(reformat, /^6\. 承認のやり直し。[^\n]*審判が承認済みの機能で機能設計・画面設計・外部IF を作り直した時は[^\n]*`intake approve`）をやり直す[^\n]*審判の承認はそのまま残る/m);
  const verdictGuide = await readFile(join(root, "docs/harness/operations/VERDICT.md"), "utf8");
  assert.match(verdictGuide, /## 凍結（hook）[\s\S]*?凍結中の文書は[^\n]*\]\(DOCUMENT_REFORMAT\.md\)[^\n]*対象外[\s\S]*?\n## task の done との順序/);
  const skill = name => readFile(join(root, `harness/skills/${name}/SKILL.md`), "utf8");
  const define = await skill("define-work");
  for (const phrase of ["doc_format: 2", "変更の履歴", "Mermaid", "該当なし（理由）", "業務の流れ", "処理フロー", "状態遷移図", "ディシジョンテーブル"]) assert.ok(define.includes(phrase), `define-work: ${phrase}`);
  assert.match(define, /`intake answer`[^\n]*質問台帳[^\n]*本文の該当箇所[^\n]*書き換えて反映[^\n]*変更の履歴に 1 行/);
  assert.match(define, /設計を変えたら本文の該当箇所を書き換え[^\n]*変更の履歴に 1 行/);
  const mock = await skill("mock-ui");
  assert.match(mock, /`## 画面遷移図`[^\n]*画面一覧・画面遷移の表と同じ画面ID[^\n]*Mermaid/);
  assert.match(mock, /設計書への反映は[^\n]*書き換え[^\n]*変更の履歴に 1 行/);
  const build = await skill("build-work");
  assert.match(build, /実装中に設計が変わったら[^\n]*本文[^\n]*書き換え[^\n]*変更の履歴に 1 行/);
});

test("審判（verdict）の手引き・コマンド一覧・skill に審判の工程がある", async () => {
  // 手引きは存在し、終了コードだけで合否が決まること、承認の取り消し（verdict revise）、人の関門（verdict-contract）、未確認の事項を書く。
  const verdict = await readFile(join(root, "docs/harness/operations/VERDICT.md"), "utf8");
  for (const phrase of ["終了コード", "verdict revise", "verdict-contract", "--expect-fail", "benchmark run", "expect run", "未確認", "canary で確認する"]) assert.ok(verdict.includes(phrase), `VERDICT.md: ${phrase}`);
  assert.match(verdict, /承認済みの審判です。変えるなら `verdict revise` で人の承認を取り直してください/);
  // 復旧経路と再検証: init --reset の順序、検査ファイルは check add の前、drift、done は承認済みの審判だけ。
  for (const phrase of ["verdict init --reset", "`verdict revise`", "drift", "検査ファイルは `check add` の前に置く", "`files` に入っていないものは凍結も承認の固定も受けない"]) assert.ok(verdict.includes(phrase), `VERDICT.md: ${phrase}`);
  assert.match(verdict, /## 承認後に要件を変えるとき[\s\S]*verdict revise[\s\S]*verdict init --session S --reset[\s\S]*--expect-fail[\s\S]*再承認/);
  assert.match(verdict, /承認の無い・`revoked` の審判では done にできない/);
  // 凍結の理由文は実装（tools/lib/verdict.mjs の check add / remove の拒否）と同じ文言。
  assert.match(await readFile(join(root, "tools/lib/verdict.mjs"), "utf8"), /承認済みの審判です。変えるなら verdict revise で人の承認を取り直してください/);
  // コマンド一覧には verdict / benchmark / expect の 3 つと、done までの順序がある。
  const cli = await readFile(join(root, "docs/harness/operations/CLI_REFERENCE.md"), "utf8");
  for (const phrase of ["verdict run", "benchmark run", "expect run", "verdict-contract", "VERDICT.md"]) assert.ok(cli.includes(phrase), `CLI_REFERENCE.md: ${phrase}`);
  assert.match(cli, /verdict run[^\n]*全 pass[^\n]*独立 reviewer[^\n]*task update --status done/);
  // task の done の要件とテスト仕様の手引きにも審判がある。
  assert.match(await readFile(join(root, "docs/harness/operations/TASK_VISIBILITY.md"), "utf8"), /verdict run[^\n]*全 pass[^\n]*独立レビュー[^\n]*task update --status done/);
  const spec = await readFile(join(root, "docs/harness/operations/TEST_SPECIFICATION.md"), "utf8");
  assert.match(spec, /## ベンチマーク[^\n]*ID \| 問い \| 正解の出し方 \| 対象の出し方 \| 言い換え/);
  assert.match(spec, /verdict init[^\n]*hints/);
  // skill の正本: define-work は init → check add → --expect-fail → verdict-contract の順、build-work と review-work は verdict run / status を置く。
  const define = await readFile(join(root, "harness/skills/define-work/SKILL.md"), "utf8");
  assert.match(define, /verdict init[^\n]*verdict check add[^\n]*--expect-fail[^\n]*verdict-contract/);
  assert.match(define, /検査ファイルは `check add` の前に置く[^\n]*`files` に入っていないものは凍結されない/);
  assert.match(define, /verdict revise[^\n]*verdict init --reset/);
  const build = await readFile(join(root, "harness/skills/build-work/SKILL.md"), "utf8");
  assert.match(build, /verdict run[^\n]*全 pass[^\n]*独立レビュー[^\n]*task update --status done/);
  assert.match(build, /承認の無い・`revoked` の審判[^\n]*done にできない/);
  assert.match(await readFile(join(root, "docs/harness/operations/TASK_VISIBILITY.md"), "utf8"), /承認済みの審判で[^\n]*done/);
  assert.match(await readFile(join(root, "harness/skills/review-work/SKILL.md"), "utf8"), /verdict status/);
  // help にも 3 つのコマンドの行がある。地図（AGENTS.md）は 140 行以内のまま審判に触れる。
  const harness = await readFile(join(root, "tools/harness.mjs"), "utf8");
  for (const line of [/^  verdict init --session ID \[--reset\]/m, /^  verdict run --session ID/m, /^  benchmark run --spec/m, /^  expect run --pipeline/m]) assert.match(harness, line);
  const agents = await readFile(join(root, "AGENTS.md"), "utf8");
  assert.ok(agents.includes("VERDICT.md"), "AGENTS.md に手引きへの案内がある");
  assert.ok(agents.split("\n").length <= 140, "AGENTS.md は 140 行以内");
  // 判断記録は開発元だけにあり、照合は tests/development-docs.source.test.mjs。
});

test("駆動役（drive）の手引き・コマンド一覧・skill に drive の要点がある", async () => {
  const read = path => readFile(join(root, path), "utf8");
  // コマンド一覧: 冒頭の drive の段落（終了コード 0 / 1 / 2・止まる理由・手引きへの案内）、Bounded loop の節の順序と loop の checks の決まり方、touches と verdict run --cwd。
  const cli = await read("docs/harness/operations/CLI_REFERENCE.md");
  assert.match(cli, /^駆動役: `node tools\/harness\.mjs drive --session ID[^\n]*終了コードは 0[^\n]*1（止まって人へ[^\n]*2（引数・読み取りの失敗）[^\n]*TASK_VISIBILITY\.md/m);
  for (const phrase of ["prerequisite", "retry-limit", "merge-conflict", "awaiting-human", "work/drive/<S>.json", "canary で実 CLI を起こして分かった事実"]) assert.ok(cli.includes(phrase), `CLI_REFERENCE.md: ${phrase}`);
  assert.match(cli, /## Bounded loop[\s\S]*### loop の checks の決まり方[\s\S]*`checksSource`[\s\S]*### 駆動役（drive）の順序[\s\S]*verdict run --task T --cwd <worktree>[\s\S]*merge（ff-only、だめなら squash）[\s\S]*reviewer（別プロセス、cwd は review worktree）[\s\S]*## Verification/); // reviewer の cwd は本線ではなく review worktree
  assert.match(cli, /task create --touches [^\n]*uc:/);
  assert.match(cli, /verdict run --cwd DIR[^\n]*`--expect-fail` とは併用できない/);
  // task の手引き: 1 task の順序、再試行 2 回、止まった時に人がすること、touches、依存の再検証。
  const tasks = await read("docs/harness/operations/TASK_VISIBILITY.md");
  assert.match(tasks, /## 駆動役（drive）で順に回す[\s\S]*1 task の順序[\s\S]*2 回まで再試行[\s\S]*task update --status ready[^\n]*同じ `drive --session S`/);
  assert.match(tasks, /`touches` 欄[^\n]*`uc:catalog\.schema\.table`[^\n]*`planned` \/ `blocked` の間だけ/);
  assert.match(tasks, /依存先の AC が今の verdict で全 pass[^\n]*policyHash は見ない[^\n]*先に `verdict run --session S --task <依存先>`/);
  // provider の互換性: 起動引数の表（provider × 役割、cwd、費用の引数）と canary で確かめた事実・残り、VS Code は案内だけ。
  const providers = await read("docs/harness/operations/PROVIDER_COMPATIBILITY.md");
  assert.match(providers, /## 駆動役（drive）の起動引数（canary で確認）/);
  assert.doesNotMatch(providers, /## 駆動役（drive）の起動引数（未検証/);
  assert.match(providers, /### canary で確かめたこと（2026-11-05）[\s\S]*Claude Code 2\.1\.318[\s\S]*GitHub Copilot CLI 1\.0\.105/);
  assert.match(providers, /### まだ確かめていないこと[\s\S]*reviewer の結論の受け渡し[\s\S]*event log[\s\S]*VS Code/);
  for (const row of ["claude / implementer", "claude / reviewer"]) assert.match(providers, new RegExp(`^\\| ${row} \\| [^\\n]*--permission-mode dontAsk --allowedTools `, "m"), row);
  // copilot の 2 行は実際のモデルを読むための --usage-output-file で終わる。段のモデルと effort の旗は implementer の行だけ。
  for (const row of ["copilot / implementer", "copilot / reviewer"]) assert.match(providers, new RegExp(`^\\| ${row} \\| [^\\n]*--no-remote-export --usage-output-file <file>\` \\|`, "m"), row);
  assert.match(providers, /^\| claude \/ implementer \| [^\n]*\[--model <段のモデル>\] \[--effort <段の effort>\]/m);
  assert.match(providers, /^\| copilot \/ implementer \| [^\n]*\[--model <段のモデル>\] \[--reasoning-effort <段の effort>\]/m);
  assert.doesNotMatch(providers, /^\| (?:claude|copilot) \/ reviewer \| [^\n]*(?:--model|--effort|--reasoning-effort|--fallback-model)/m, "独立レビューの行にモデルと effort の旗を書かない");
  assert.doesNotMatch(providers, /^\| (?:claude|copilot) \/ [^\n]*(?:--permission-mode default|--no-remote )/m, "表に default・--no-remote を残さない");
  assert.match(providers, /既定 30/);
  assert.match(providers, /GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS=true/);
  assert.match(providers, /自律ループ（`tools\/lib\/loop\.mjs`）の copilot の子にも同じ変数/, "loop の copilot にも足すことを書く");
  // drive は「shell(node:*) を既定にしない」の例外。前置きの deny と command-policy では迂回を止められず、隔離を外側に置く。
  assert.match(providers, /案件の実利用でこの許可を既定にはしません。ただし駆動役（drive）の無人起動は例外/);
  assert.match(providers, /- node・npm の許可と隔離: [^\n]*`Bash\(node:\*\)`[^\n]*`Bash\(npm:\*\)`[^\n]*`node -e`[^\n]*`npm exec`[^\n]*`--allow-all-tools`[^\n]*隔離（worktree、資格情報を環境から除く、本番の資格情報を置かない）/);
  // canary で観測したことと、まだ確かめていないことを分ける。
  assert.match(providers, /### canary で確かめたこと[\s\S]*Claude の Stop hook が動き[\s\S]*Copilot の implementer[^\n]*実装・審判 pass・merge まで通った[\s\S]*### まだ確かめていないこと/);
  const unconfirmed = providers.slice(providers.indexOf("### まだ確かめていないこと"), providers.indexOf("## 役割定義（agent）"));
  assert.match(unconfirmed, /dontAsk[^\n]*PreToolUse hook が実際に deny を出す/);
  assert.match(unconfirmed, /`GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS` を足した後の drive・loop/);
  for (const flag of ["--sandbox", "--no-ask-user", "--max-autopilot-continues", "--name"]) assert.ok(unconfirmed.includes(`\`${flag}\``), flag);
  assert.doesNotMatch(unconfirmed, /Stop hook/, "観測済みの Stop hook を未確認に残さない");
  for (const row of ["claude / implementer", "claude / reviewer", "copilot / implementer", "copilot / reviewer"]) assert.match(providers, new RegExp(`^\| ${row} \|[^\n]*\| (?:worktree|本線)[^\n]*\| [^\n]*(?:--max-budget-usd|--max-ai-credits|同上)`, "m"), row);
  assert.match(providers, /^\| vscode \| 起こさない。task と worktree を用意し[^\n]*案内して止まるだけ/m);
  assert.ok(providers.includes("tools/lib/provider-launch.mjs"));
  // 役割定義の正本・道具の写し表・deny の導き方。claude の行にも --disallowedTools。
  assert.match(providers, /## 役割定義（agent）の正本と生成\n[\s\S]*`harness\/agents\/<id>\.md`[\s\S]*生成物[^\n]*手で編集しない/);
  for (const [word, claude] of [["read", "`Read`"], ["search", "`Grep, Glob`"], ["execute", "`Bash`"], ["edit", "`Edit, Write`"]]) assert.match(providers, new RegExp(`^\\| \`${word}\` \\| ${claude} \\| \`"${word}"\` \\|$`, "m"), word);
  assert.match(providers, /^\| 1 語（例 `databricks`） \| `shell\(databricks:\*\)` \| `Bash\(databricks:\*\)` \|$/m);
  assert.match(providers, /^\| 2 語以上（例 `git push`） \| `shell\(git push\)` \| `Bash\(git push:\*\)` \|$/m);
  for (const row of ["claude / implementer", "claude / reviewer"]) assert.match(providers, new RegExp(`^\\| ${row} \\| [^\\n]*--disallowedTools <常時 deny>`, "m"), row);
  // 審判の手引き: --cwd、依存の再検証、drive が verdict run を呼ぶ 3 か所。
  const verdict = await read("docs/harness/operations/VERDICT.md");
  assert.match(verdict, /### `--cwd`\n[\s\S]*root[\s\S]*`--expect-fail` とは併用できない/);
  assert.match(verdict, /### 依存の再検証\n[\s\S]*依存先の AC が今の verdict で全 pass/);
  assert.match(verdict, /## 駆動役（drive）が `verdict run` を呼ぶ所[\s\S]*--cwd tmp\/worktrees\/T[\s\S]*回帰[\s\S]*局面 F[^\n]*`verdict run --session S`（全件）/);
  // 改善ループ: loop の checks の切り替え（config / verdict / default）。
  const loop = await read("docs/harness/operations/IMPROVEMENT_LOOP.md");
  assert.match(loop, /`checksSource`/);
  for (const source of ["`config`", "`verdict`", "`default`"]) assert.ok(loop.includes(source), `IMPROVEMENT_LOOP.md: ${source}`);
  // skill の正本: orchestrate-work は drive の使い方と止まった時の戻し方、build-work は implementer の約束と touches、review-work は reviewer の約束。
  const orchestrate = await read("harness/skills/orchestrate-work/SKILL.md");
  assert.match(orchestrate, /node tools\/harness\.mjs drive --session S[^\n]*--dry-run[^\n]*--once/);
  assert.match(orchestrate, /drive が止まった時[^\n]*あなたの番[^\n]*task update --status ready[^\n]*同じ `drive --session S`/);
  assert.ok(orchestrate.includes("node tools/harness.mjs context"), "orchestrate-work は context の案内を残す");
  const build = await read("harness/skills/build-work/SKILL.md");
  assert.match(build, /task create --touches/);
  assert.match(build, /駆動役（`drive`）に起こされた implementer[\s\S]*worktree[^\n]*の中だけ[\s\S]*`work\/` には触らない[\s\S]*検査を弱めて通さない[\s\S]*verdict run --session S --task T[\s\S]*commit する/);
  const review = await read("harness/skills/review-work/SKILL.md");
  // reviewer はファイルを書かず結論を最後の出力に JSON で出し、review JSON に書き戻すのは drive。
  assert.match(review, /## 駆動役（drive）に起こされた時[\s\S]*別のプロセス（fresh context[\s\S]*最後のメッセージの末尾に[^\n]*```json[\s\S]*書き戻すのは drive[\s\S]*ファイルを書かない。コードも[^\n]*変えない/);
  assert.doesNotMatch(review, /同じ path に書き戻す/);
  assert.match(review, /審判が pass した後の「意味」/);
  // 判断記録は開発元だけにあり、照合は tests/development-docs.source.test.mjs。
});

test("drive の worktree の審判と回帰は記録しない run で、記録を書くのは本線の審判と局面 F だけ、と文書がこの挙動に揃っている", async () => {
  const read = path => readFile(join(root, path), "utf8");
  // コマンド一覧: 冒頭の drive の段落・流れ図・並行の項に、記録しない run がある。古い「result.cwd 付きで記録」「他の task の審判を待たせる」が無い。
  const cli = await read("docs/harness/operations/CLI_REFERENCE.md");
  assert.doesNotMatch(cli, /merge から done までの間は他の task の審判を待たせる/);
  const driveLine = cli.match(/^駆動役: [^\n]*/m)?.[0] ?? "";
  assert.ok(driveLine, "CLI_REFERENCE.md に駆動役の段落がある");
  assert.ok(!driveLine.includes("`result.cwd` 付きで記録され"), "駆動役の段落に result.cwd 付きの記録の説明が残っていない");
  assert.match(driveLine, /`verdict run --task T --cwd <worktree>` と同じ検査[^\n]*審判の記録[^\n]*に書かない[^\n]*記録しない run/);
  assert.match(driveLine, /done と依存の根拠は merge の後の本線の審判の結果だけ/);
  const flow = cli.match(/### 駆動役（drive）の順序[\s\S]*?```text\n([\s\S]*?)```/)?.[1] ?? "";
  assert.match(flow, /verdict run --task T --cwd <worktree>（記録しない run）/);
  assert.match(flow, /merge（ff-only、だめなら squash）→ 本線で審判を回し直す/);
  const parallel = cli.match(/^- 同時に進むのは implementer の試行[^\n]*/m)?.[0] ?? "";
  assert.ok(parallel, "CLI_REFERENCE.md に並行の項がある");
  assert.doesNotMatch(parallel, /`verdict run` も 1 本ずつ/);
  assert.match(parallel, /記録しない run[^\n]*審判の順番待ちを通らず[^\n]*待たずに進む[^\n]*記録を書く `verdict run`[^\n]*1 本ずつ/);
  // task の手引き: 手順 4 は記録に書かない run で、1 本ずつではない。done の根拠は本線の審判。
  const tasks = await read("docs/harness/operations/TASK_VISIBILITY.md");
  const step4 = tasks.match(/^4\. drive が凍結ファイル[^\n]*/m)?.[0] ?? "";
  assert.ok(step4, "TASK_VISIBILITY.md に手順 4 がある");
  assert.doesNotMatch(step4, /`verdict run` は 1 本ずつ/);
  assert.doesNotMatch(step4, /結果とログは本線に書く/);
  assert.match(step4, /審判の記録[^\n]*に書かない/);
  assert.match(step4, /done と依存の根拠[^\n]*本線で回し直す審判/);
  // 要件の文書（開発元の docs/development/）の注記の照合は tests/development-docs.source.test.mjs。
});

test("局面 B（正解を決める）の手順・文書標準・審判の手引きにベンチマーク文書がある", async () => {
  const read = path => readFile(join(root, path), "utf8");
  const benchmarkPath = "docs/product/requirements/<機能名>-ベンチマーク.md";
  // define-work の正本: 質問を絞る手順と画面の承認の手順の間に局面 B があり、Q-07 の答えで分ける。
  const define = await read("harness/skills/define-work/SKILL.md");
  assert.match(define, /^4\. 前提を書き、質問は[\s\S]*^5\. 正解を決める（局面 B）[\s\S]*^6\. 画面がある時は[\s\S]*^7\. 文書は[\s\S]*^8\. 作業記録に/m);
  assert.match(define, /^5\. [^\n]*Q-07[^\n]*指標の定義・画面の切り口・Genie の答え[^\n]*「あり」なら[^\n]*手動プロトタイプ[^\n]*人が正解を書く[^\n]*「なし」なら[^\n]*ベンチマーク[^\n]*正解を書くだけ/m);
  assert.ok(define.includes(benchmarkPath), "define-work: ベンチマーク文書の path");
  // 正解は人が書き、AI は候補・言い換え・SQL の下書きまで。公式の目安は 10〜20 問と合格率 80%。
  assert.match(define, /正解は人が書く。AI は問いの候補・言い換え・SQL の下書きまで/);
  assert.match(define, /10〜20 問[^\n]*80%[^\n]*UAT/);
  // 画面の切り口は「この画面で」の問いにし、対象の出し方は手動（分母から外れる）。
  assert.match(define, /「この画面でこの問いに答えられる」[^\n]*`対象の出し方` は `手動`[^\n]*分母から外れる/);
  assert.match(define, /手動プロトタイプは承認ではない/);
  // 列の説明は TEST_SPECIFICATION を参照し、skill に複製しない（5 列の並びを書き写さない）。
  assert.ok(define.includes("docs/harness/operations/TEST_SPECIFICATION.md"), "define-work: 列の説明への参照");
  assert.doesNotMatch(define, /ID \| 問い \| 正解の出し方/);
  // 依頼の承認で固定し、審判の承認後は凍結される。審判へは benchmark run --spec で登録し、比べる問いの無い機能は登録しない。
  assert.match(define, /`intake approve`[^\n]*要件定義・機能設計と一緒に固定[^\n]*凍結/);
  assert.match(define, /verdict check add[^\n]*--kind benchmark[^\n]*benchmark run --spec docs\/product\/requirements\/<機能名>-ベンチマーク\.md[^\n]*登録しない/);
  assert.match(define, /「機能ごと」（要件定義とそれに添えるベンチマーク/);
  // mock-ui の正本: 配置の相談と正式な承認の間に手動プロトタイプの節があり、承認ではない。
  const mock = await read("harness/skills/mock-ui/SKILL.md");
  assert.match(mock, /## 配置・動きを段階的に相談する[\s\S]*## 指標・切り口の手動プロトタイプ[\s\S]*## 操作の確認と正式な承認/);
  const prototype = mock.split("## 指標・切り口の手動プロトタイプ")[1].split("## 操作の確認と正式な承認")[0];
  for (const phrase of ["Q-07", "databricks-synthetic-data-gen", "databricks-metric-views", "databricks-aibi-dashboards", "本番データに接続しない", "ui-mock の代わりでもない", "AppKit", "承認ではない", benchmarkPath]) assert.ok(prototype.includes(phrase), `mock-ui の手動プロトタイプ: ${phrase}`);
  assert.match(mock, /「指標・切り口の手動プロトタイプ（正解を決めるため）」のどれかを先に見分ける/);
  assert.match(mock, /一部の合意、指標・切り口の手動プロトタイプでは承認にしない/);
  // 実行計画の雛形: Q-07 の答えに応じてベンチマークを書く。
  assert.match(await read("harness/templates/execution-plan.md"), /Q-07 の答えに応じてベンチマークを書く（あり: 手動プロトタイプの後に人が正解を書く。なし: 正解を書くだけ）。依頼の承認（`intake approve`）の前に書き、後で直したら承認を取り直す/);
  assert.match(await read("harness/skills/define-work/SKILL.md"), /ベンチマークは依頼の承認（`intake approve`）の前に書く。/);
  assert.match(await read("harness/skills/define-work/SKILL.md"), /承認後は要件・ベンチマーク・テスト仕様・検査ファイルが凍結され/);
  // 文書標準: 書かないものに「手段を書き込まない」、要件定義の行にベンチマーク（表の行は増やさない）。
  const standard = await read("docs/harness/operations/DOCUMENTATION_STANDARD.md");
  const notWritten = standard.split("## 書かないもの")[1].split("\n## ")[0];
  assert.match(notWritten, /^- 要件定義・受入条件・task の `done_when` には結果（Done when・non-goals・受入条件）を書き、手段を書き込まない（手段は機能設計と全体設計の技術の判断に書く）。$/m);
  const requirementRow = standard.split("\n").find(line => line.startsWith("| 機能ごと | `docs/product/requirements/<機能名>-要件定義.md` |"));
  assert.ok(requirementRow, "要件定義の行がある");
  assert.ok(requirementRow.includes("`docs/product/requirements/<機能名>-ベンチマーク.md` を要件定義の一部として添える"), "要件定義の行にベンチマーク");
  assert.ok(requirementRow.includes("依頼の承認で要件定義と一緒に固定"), "要件定義の行に承認での固定");
  assert.equal(standard.split("\n").filter(line => line.startsWith("| 機能ごと |")).length, 6, "機能ごとの文書の種類は増やさない");
  // テスト仕様の手引き: 新しい依頼の置き場所はベンチマーク文書、既存の節も読める。6 列目と BM-NN。
  const spec = await read("docs/harness/operations/TEST_SPECIFICATION.md");
  assert.match(spec, /^- `## ベンチマーク`[^\n]*新しい依頼ではベンチマーク文書 `docs\/product\/requirements\/<機能名>-ベンチマーク\.md`[^\n]*既存の案件のテスト仕様の `## ベンチマーク` 節も読める[^\n]*`benchmark run --spec/m);
  assert.match(spec, /6 列目に任意の `期待する結果`[^\n]*比較には使わない/);
  assert.match(spec, /`BM-01` から/);
  // 審判の手引き: --spec の例はベンチマーク文書、verdict init が benchmarks に集めて凍結する。
  const verdict = await read("docs/harness/operations/VERDICT.md");
  assert.match(verdict, /benchmark run --spec docs\/product\/requirements\/売上-ベンチマーク\.md/);
  assert.match(verdict, /verdict check add [^\n]*--kind benchmark -- node tools\/harness\.mjs benchmark run --spec docs\/product\/requirements\/売上-ベンチマーク\.md/);
  assert.match(verdict, /^\| `benchmarks` \|[^\n]*`requirement:`[^\n]*-ベンチマーク\.md[^\n]*`verdict init`[^\n]*凍結/m);
  assert.match(verdict, /既存の案件のテスト仕様の `## ベンチマーク` 節も[^\n]*読める/);
  assert.match(verdict, /verdict JSON の `requirement`・`testSpecs`・`benchmarks`・全 `files`/);
  // コマンド一覧: intake approve が固定する文書にベンチマーク（新しい依頼）がある。
  const cli = await read("docs/harness/operations/CLI_REFERENCE.md");
  assert.match(cli, /`intake approve` が固定する文書[^\n]*要件定義・機能設計[^\n]*新しい依頼ではベンチマーク/);
  // 判断記録は開発元だけにあり、照合は tests/development-docs.source.test.mjs。
});

test("define-work の手順 7 に、非本番の検証環境を環境設計へ書く字下げの段落がある", async () => {
  const define = await readFile(join(root, "harness/skills/define-work/SKILL.md"), "utf8");
  // 番号付きの手順は 1〜8 のまま増やさない。
  assert.deepEqual(define.split("\n").filter(line => /^\d+\. /.test(line)).map(line => line.split(".")[0]), ["1", "2", "3", "4", "5", "6", "7", "8"]);
  // 手順 7 と手順 8 の間の字下げの段落で述べる。
  const step7 = define.split(/^7\. /m)[1].split(/^8\. /m)[0];
  const paragraph = step7.split("\n").find(line => /^ {3}\S/.test(line) && line.includes("環境設計"));
  assert.ok(paragraph, "手順 7 に環境設計の字下げの段落がある");
  assert.match(paragraph, /環境設計[^\n]*Q-05（使ってよい環境）[^\n]*`\.harness\/local\.json`[^\n]*非本番の検証環境（workspace の URL・プロファイル・target）[^\n]*操作の担当（AI／人）[^\n]*配備の状態/);
  assert.match(paragraph, /Bundle を使う製品なら[^\n]*`databricks\.yml` の `targets` と `platform init` の役割の対応[^\n]*配備先ごとの `workspace\.host` を足すことを提案する/);
  assert.match(paragraph, /URL と決め事は人が決める[^\n]*ひな型には固定せず[^\n]*`platform\.config\.json` を直接編集しない/);
});

test("製品文書の名前: 文書標準に名前の表と規則があり、手引き・skill・雛形に英字の --name と英語の置き場の例が無い", async () => {
  const read = path => readFile(join(root, path), "utf8");
  // 照合の対象: 手引き・skill の正本・雛形（starters のコードは除く）・指示の正本。
  const targets = ["harness/instructions.json"];
  for (const entry of await readdir(join(root, "docs/harness/operations"), { withFileTypes: true })) if (entry.isFile() && entry.name.endsWith(".md")) targets.push(`docs/harness/operations/${entry.name}`);
  for (const name of await skillDirectories()) targets.push(`harness/skills/${name}/SKILL.md`);
  for (const entry of await readdir(join(root, "harness/templates"), { withFileTypes: true })) if (entry.isFile()) targets.push(`harness/templates/${entry.name}`);
  assert.ok(targets.length > 40, `照合の対象が少なすぎる: ${targets.length}`);
  // 製品文書の役割のフォルダーと実行計画の置き場。ここに英数字だけのファイル名の例を書かない（索引の INDEX.md・README.md は除く）。
  const place = /(?:docs\/product\/(?:requirements|functions|ui|interfaces|tests|architecture|data|environments|runbooks|decisions|knowledge)|work\/plans)\/([^\s`"'()[\]|,<>]+)/g;
  const found = [];
  for (const path of targets) {
    const text = await read(path);
    // intake create の --name に英字・ローマ字のスラッグを渡す例（--name orders-api）。scaffold --name はコードの出力先の名前なので対象外。
    for (const line of text.split("\n").filter(line => /intake create\b/.test(line))) {
      if (/--name[ =]["']?[A-Za-z0-9_-]+["']?(?:[\s`]|$)/.test(line)) found.push(`${path}: intake create の英字の --name: ${line.trim().slice(0, 120)}`);
    }
    for (const match of text.matchAll(place)) {
      const name = match[1];
      if (/^[A-Za-z0-9_.-]+\.(?:md|json)$/.test(name) && !/^(?:INDEX|README)\.md$/.test(name)) found.push(`${path}: 英語の置き場の例: ${match[0]}`);
    }
  }
  assert.deepEqual(found, []);
  // 代表の例を名指しでも確かめる（上の照合が壊れても抜けないように）。
  assert.doesNotMatch(await read("docs/harness/operations/PLATFORM_PLAYBOOK.md"), /intake create --name orders-api/);
  for (const path of ["docs/harness/operations/UI_RUNTIME_FIDELITY.md", "harness/skills/mock-ui/SKILL.md"]) {
    const text = await read(path);
    assert.doesNotMatch(text, /docs\/product\/ui\/FEATURE\.json/, path);
    assert.ok(text.includes("docs/product/ui/<機能名>-画面契約.json"), `${path}: 画面の契約の名前`);
  }
  assert.doesNotMatch(await read("docs/harness/operations/PROJECT_INDEX.md"), /\/main\.md/);
  assert.doesNotMatch(await read("harness/templates/execution-plan.md"), /PLAN-SLUG|REQUIREMENT\.md|DESIGN\.md/);
  // define-work: --title は日本語の業務名、--name はぶつかる時だけ日本語で渡す。
  assert.match(await read("harness/skills/define-work/SKILL.md"), /`--title` は日本語の業務名[^\n]*`--name` は同じ題名とぶつかる時だけ日本語で渡す（英字・ローマ字のスラッグにしない/);
  // 文書標準: 名前の表（文書 / 置き場と名前 / 例）と規則 1〜5。
  const standard = await read("docs/harness/operations/DOCUMENTATION_STANDARD.md");
  const names = standard.split("### 文書の名前")[1]?.split("\n## ")[0] ?? "";
  assert.match(names, /^\| 文書 \| 置き場と名前 \| 例 \|$/m);
  assert.match(names, /^\| 機能ごとの設計書 \| `docs\/product\/<役割>\/<機能名>-<種類>\.md`[^\n]*\| `docs\/product\/ui\/売上訂正-画面設計\.md` \|$/m);
  assert.match(names, /^\| 製品に1つの文書 \| `docs\/product\/<役割>\/<種類>\.md`。分ける時は `<種類>-<領域>\.md` \|/m);
  assert.match(names, /^\| 画面の契約 \| `docs\/product\/ui\/<機能名>-画面契約\.json` \|/m);
  assert.match(names, /^\| 知見 \| `docs\/product\/knowledge\/<題>\.md`[^\n]*`-2`/m);
  assert.match(names, /^\| 判断記録 \| `docs\/product\/decisions\/ADR-NNNN-<日本語の題>\.md` \|/m);
  assert.match(names, /^\| 依頼記録（設計書ではない） \| `docs\/product\/intake\/<日時>-<機能名>\/`/m);
  assert.match(names, /^1\. 機能名は依頼の日本語の業務名にする。日時・依頼ID・英字やローマ字のスラッグを付けない。[^\n]*日本語の文字（かな・漢字）を含まなければ、`intake create` は文書を作らずに止まる[^\n]*`testspec draft --feature`[^\n]*`<同じ機能名>-要件定義\.md` の時（旧案件の互換）だけ通る/m);
  assert.match(names, /^2\. 製品に1つの文書は `<種類>\.md`[^\n]*`<種類>-<領域>\.md`/m);
  assert.match(names, /^3\. [^\n]*`<機能名>-画面契約\.json`[^\n]*`<題>\.md`[^\n]*日時を付けない[^\n]*`ADR-NNNN-<日本語の題>\.md`[^\n]*形 3 の ID ごとの文書も ID で参照されるので ID を先に置く（規則 6）。番号・ID を先に置くのはこの 2 つだけ/m);
  assert.match(names, /^4\. `docs\/product\/intake\/<日時>-<機能名>\/` は道具の依頼記録で、設計書ではない。[^\n]*名前を変えない/m);
  assert.match(names, /^5\. 既存の文書の名前は変えない。[^\n]*0\.8\.x の旧名[^\n]*そのまま読める/m);
  assert.match(standard, /^### 文書の名前$/m);
  // 判断記録と要件の文書（開発元の docs/development/）の照合は tests/development-docs.source.test.mjs。
});

test("形 3 の設計の文書は ID ごとの 1 件 1 文書で、文書の決まり・手引き・skill・雛形・案件の README が同じ名前と CLI を書く", async () => {
  const read = path => readFile(join(root, path), "utf8");
  const section = (text, heading) => text.split(heading)[1]?.split(/\n#{2,3} /)[0] ?? "";
  // 文書の決まり: 「依頼のたびに作る」は形 2 だけ。形 3 は ID ごと、形 2 は今のまま。
  const standard = await read("docs/harness/operations/DOCUMENTATION_STANDARD.md");
  const unit = section(standard, "## 製品の文書の単位");
  assert.doesNotMatch(unit, /^製品に1つの文書と、機能（依頼）ごとの文書に分ける。[^\n]*機能ごとの文書は依頼のたびに作る。$/m, "形を問わず依頼のたびに作る、と書かない");
  assert.match(unit, /^- 形 3 の要件の組（段 2・3 の依頼）では、設計の文書を ID ごとに 1 件 1 文書にする[^\n]*依頼のたびに作らず[^\n]*`intake create` は設計の文書を作らず、要件の承認の後に `design new` で作る。テスト仕様は要求ごとに `testspec draft --id` で作る。$/m);
  assert.match(unit, /^- 形 2 の要件[^\n]*今までどおりで、機能（依頼）ごとの文書を依頼のたびに作る[^\n]*要件を形 3 へ移す（\[REQUIREMENTS_MIGRATION\]\(REQUIREMENTS_MIGRATION\.md\)）。$/m);
  for (const path of ["docs/product/functions/FN-NN-<題>.md", "docs/product/ui/UI-NN-<題>.md", "docs/product/ui/RP-NN-<題>.md", "docs/product/functions/BT-NN-<題>.md", "docs/product/interfaces/IF-NN-<題>.md", "docs/product/tests/REQ-NN-<題>-テスト仕様.md"]) {
    assert.ok(unit.split("\n").some(line => line.startsWith(`| ID ごと（形 3） | \`${path}\` |`)), `単位の表: ${path}`);
  }
  assert.match(unit, /設計の文書の front matter は `id` と `title` だけにし、結び付きの欄を持たない/);
  assert.match(unit, /要求 → 機能は要求の文書の front matter の `機能`/);
  assert.match(unit, /テスト仕様の front matter の `id` は要求の ID にする。`requirement:`[^\n]*書かない/);
  assert.match(unit, /作業記録は設計の文書の組（`designs:`）を持ち、task の `architecture:` はその中の 1 件/);
  const names = section(standard, "### 文書の名前");
  assert.match(names, /^\| ID ごとの設計の文書（形 3） \| `docs\/product\/<役割>\/<ID>-<題>\.md`（`design new` が作る。役割は ID の種類で決まる: FN と BT は `functions`、UI と RP は `ui`、IF は `interfaces`） \|/m);
  assert.match(names, /^\| 要求ごとのテスト仕様（形 3） \| `docs\/product\/tests\/REQ-NN-<題>-テスト仕様\.md`（`testspec draft --id` が作る） \|/m);
  assert.match(names, /^6\. 形 3 の ID ごとの文書は `<ID>-<題>\.md`（テスト仕様は `REQ-NN-<題>-テスト仕様\.md`）にし、役割のフォルダーの直下に置く。[^\n]*設計の段で新しい番号を採らない（`design new` は 21 に無い ID を断る）/m);
  assert.match(names, /^5\. [^\n]*依頼ごとに作った旧い設計書（`<機能名>-機能設計\.md` など）も読み続け、ID ごとの文書へ移す道具は無い/m);
  // コマンド一覧: design new と testspec draft --id の項、採番の種類に RP・BT・IF。
  const cli = await read("docs/harness/operations/CLI_REFERENCE.md");
  const designLine = cli.split("\n").find(line => line.startsWith("- `design new --id FN-NN|UI-NN|RP-NN|BT-NN|IF-NN --title T [--session <作業記録>]`:")) ?? "";
  for (const phrase of ["`21-機能と画面.md` にある ID を受けて", "採番はしない", "`docs/product/functions/FN-NN-<題>.md`", "`docs/product/interfaces/IF-NN-<題>.md`", "`work/approvals/*/product-intent.json`", "要確認の決定にだけある ID も断る", "`designs:`", "`id` と `title` だけ"]) assert.ok(designLine.includes(phrase), `CLI_REFERENCE の design new: ${phrase}`);
  const draftLine = cli.split("\n").find(line => line.startsWith("- `testspec draft --id REQ-NN`:")) ?? "";
  for (const phrase of ["`docs/product/tests/REQ-NN-<題>-テスト仕様.md`", "承認済みの作るものの決定が無ければ断る", "`testspec draft --feature` は今のまま"]) assert.ok(draftLine.includes(phrase), `CLI_REFERENCE の testspec draft --id: ${phrase}`);
  assert.match(cli, /^- `requirements id --kind G\|REQ\|BR\|NF\|FN\|UI\|RP\|BT\|IF\|DATA\|EX\|ISS\|Q\|AC \[--count N\]`:/m);
  assert.match(cli, /^node tools\/harness\.mjs design new --id FN-01 --title "[^"]+" --session SESSION_ID$/m);
  assert.match(cli, /^node tools\/harness\.mjs testspec draft --id REQ-01$/m);
  // テスト仕様の手引き: --id の行、要求ごとの節、検査のファイルは後の依頼が新しく作る。
  const spec = await read("docs/harness/operations/TEST_SPECIFICATION.md");
  assert.match(spec, /^\| `testspec draft --id REQ-NN` \| `docs\/product\/tests\/REQ-NN-<題>-テスト仕様\.md`/m);
  const perRequirement = section(spec, "## 形 3 の要求ごとのテスト仕様");
  assert.match(perRequirement, /審判の検査のファイル（`checks\[\]\.files`）は承認の後も凍結が続く。後の依頼は、同じ機能を扱う時でも、その依頼の新しい要求のテスト仕様と新しい試験のファイルを作る/);
  assert.match(perRequirement, /他のまとまりの試験を混ぜない/);
  // skill: define-work の設計の段、build-work の凍結と承認の取り直し、mock-ui の画面の文書、update-harness の旧い設計書。
  const define = await read("harness/skills/define-work/SKILL.md");
  const designStage = section(define, "### 形 3 の設計の文書（要件の承認の後）");
  for (const phrase of ["依頼のたびに設計書を作らない", "`intake create` は設計の文書もテスト仕様も作らない", "`node tools/harness.mjs design new --id FN-NN|UI-NN|RP-NN|BT-NN|IF-NN --title \"<題>\" [--session <作業記録>]`", "採番はしない", "`designs:`", "`node tools/harness.mjs testspec draft --id REQ-NN`", "要求の文書の `機能` で同じ機能に結ぶ（21 の行は足さない）"]) assert.ok(designStage.includes(phrase), `define-work の設計の段: ${phrase}`);
  assert.match(define, /要求 → 機能は要求の文書の front matter の `機能` に[^\n]*21 の機能の行に要求の列を持たない/);
  const build = await read("harness/skills/build-work/SKILL.md");
  assert.match(build, /審判の検査のファイル（`checks\[\]\.files`）は、作業記録が終わった後も凍結が続く。後の依頼は、同じ機能を扱う時でも先の依頼の試験のファイルに書き足さず、新しい試験のファイルを作って自分の審判に登録する。/);
  assert.match(build, /後の依頼が機能の文書を変えると、同じ文書を組（`designs:`）に持つ進行中の先の依頼の範囲の承認は `context-changed`、画面の承認は「承認が古い」で止まる。止めを緩めず、先の依頼の担当が変わった所を読んで承認を取り直す/);
  assert.match(build, /形 3 は要求ごとの `docs\/product\/tests\/REQ-NN-<題>-テスト仕様\.md`/);
  assert.match(await read("harness/skills/mock-ui/SKILL.md"), /画面ごとの文書 `docs\/product\/ui\/UI-NN-<題>\.md`[^\n]*`node tools\/harness\.mjs design new --id UI-NN --title "<題>" --session <作業記録>`/);
  assert.match(await read("harness/skills/update-harness/SKILL.md"), /更新の中で ID ごとの文書（`FN-NN-<題>\.md` など）へ移さない[^\n]*`design new --id`[^\n]*`testspec draft --id REQ-NN`/);
  // 品質の標準（docs/product/standards/QUALITY.md）と製品の文書の README（docs/product/README.md）は案件の持ち物で、案件が書き換えてよく、
  // 新しい案件には create-project が配布の bootstrap の写し（harness/project-bootstrap.json）を置く。品質の標準は bootstrap の写しを読み
  // （開発元では実物と同じ文であることを下で確かめる）、開発元の README の表は開発元だけで確かめる。新しい案件の README は下の bootstrap で確かめる。
  const bootstrap = JSON.parse(await read("harness/project-bootstrap.json")).files;
  const source = await isHarnessSource(root);
  assert.match(bootstrap["docs/product/standards/QUALITY.md"], /要求ごと（`docs\/product\/tests\/REQ-NN-<題>-テスト仕様\.md`）/, "bootstrap の docs/product/standards/QUALITY.md");
  if (source) assert.match(await read("docs/product/README.md"), /^\| `functions\/FN-NN-<題>\.md` \|/m, "docs/product/README.md");
  // 手引きの残り: 名前の決まりの改めを書く。
  for (const [path, pattern] of [
    ["docs/harness/operations/REQUIREMENTS_MIGRATION.md", /`design new --id`[^\n]*`testspec draft --id REQ-NN`/],
    ["docs/harness/operations/DELIVERY_ASSURANCE.md", /形 3 は要求ごとの `docs\/product\/tests\/REQ-NN-<題>-テスト仕様\.md`/],
    ["docs/harness/operations/DOCUMENT_REFORMAT.md", /形 3 の ID ごとの設計の文書[^\n]*対象外/],
    ["docs/harness/operations/PROJECT_INDEX.md", /`docs\/product\/functions\/FN-NN-<題>\.md`/],
    ["docs/harness/operations/UI_RUNTIME_FIDELITY.md", /`screens\[\]\.id` を画面 ID（`UI-NN`）にして、その画面の文書（`docs\/product\/ui\/UI-NN-<題>\.md`）が組にあることを確かめる/],
    ["docs/harness/operations/UPDATING_EXISTING_PROJECTS.md", /更新では ID ごとの文書へ移さない[^\n]*`design new --id`/],
    ["docs/harness/operations/VERDICT.md", /先の依頼のテスト仕様と検査のファイル（`checks\[\]\.files`）に書き足さず/],
    ["harness/templates/product-architecture.md", /^\| [^|]*形 3[^|]* \| `docs\/product\/functions\/FN-NN-<題>\.md`/m],
    ["harness/templates/execution-plan.md", /形 3 の要件の組の依頼では、front matter の `design:` を書かない/],
  ]) assert.match(await read(path), pattern, path);
  // 開発元では、品質の標準は配布の bootstrap の写しと同じ文（案件では案件が書き換えてよいので比べない）。
  if (source) assert.equal(bootstrap["docs/product/standards/QUALITY.md"], (await read("docs/product/standards/QUALITY.md")).replaceAll("\r\n", "\n"));
  assert.ok(bootstrap["docs/product/README.md"].includes("`<役割>/<ID>-<題>.md`"), "新しい案件の README に ID ごとの名前");
});

test("正式な画面承認の証拠に画面幅・倍率ごとの 3 項目の実測があり、4 か所が同じ節を指す", async () => {
  const read = path => readFile(join(root, path), "utf8");
  const items = ["見出しと入力欄の整列", "入力文字の見切れ", "表の収まり"];
  // mock-ui の正式承認の節: 設計で決めた画面幅・倍率ごとに 3 項目を実測し、初期配置の相談には求めず、値は案件ごとに設計で決め、雛形を案内する。
  const mock = await read("harness/skills/mock-ui/SKILL.md");
  const formal = mock.split("## 操作の確認と正式な承認")[1].split("\n## ")[0];
  const paragraph = formal.split("\n").find(line => line.includes("画面幅・倍率ごとの実測")) ?? "";
  assert.match(paragraph, /画面設計で決めた画面幅・倍率ごとの実測/);
  for (const item of items) assert.ok(paragraph.includes(item), `mock-ui の実測: ${item}`);
  assert.match(paragraph, /値は案件ごとに画面設計で決める/);
  assert.match(paragraph, /最初の配置の相談には求めない/);
  assert.match(paragraph, /`harness\/templates\/ui-measure\/`/);
  assert.match(paragraph, /`previews\[\]\.evidence`/);
  // 配置の相談の節には実測を持ち込まない。
  const consult = mock.split("## 配置・動きを段階的に相談する")[1].split("\n## ")[0];
  assert.doesNotMatch(consult, /実測|ui-measure/);
  // 画面の手引き: 手順 5 の後に節があり、previews.evidence の説明からその節へつながる。
  const fidelity = await read("docs/harness/operations/UI_RUNTIME_FIDELITY.md");
  const section = fidelity.split("### 画面幅・倍率ごとの実測")[1]?.split("\n## ")[0] ?? "";
  assert.ok(fidelity.indexOf("5. 正式な操作確認へ進むとき") < fidelity.indexOf("### 画面幅・倍率ごとの実測"), "手順 5 の後に節がある");
  for (const item of items) assert.ok(section.includes(item), `UI_RUNTIME_FIDELITY の実測: ${item}`);
  for (const phrase of ["最初の配置の相談には求めない", "案件ごとに画面設計で決め", "ハーネスは値を固定しない", "harness/templates/ui-measure/", "推定", "HARNESS_EVIDENCE_DIR"]) assert.ok(section.includes(phrase), `UI_RUNTIME_FIDELITY の実測: ${phrase}`);
  assert.match(fidelity, /^\| previews \|[^\n]*evidence:[^\n]*\[画面幅・倍率ごとの実測\]\(#画面幅倍率ごとの実測\)/m);
  // 統合の確認・画面の標準・証拠の雛形が同じ要求を指す。
  const integration = await read("docs/harness/operations/INTEGRATION_CONTRACT.md");
  assert.match(integration, /\[画面幅・倍率ごとの実測\]\(UI_RUNTIME_FIDELITY\.md#画面幅倍率ごとの実測\)/);
  // FRONTEND.md は案件の持ち物で更新では上書きされないため、案件の写しではなく配布物の既定の写し（harness/project-bootstrap.json）を確かめる。
  // 正本の FRONTEND.md と写しの一致は、開発元で project-creation.test が確かめる。
  const frontend = JSON.parse(await read("harness/project-bootstrap.json")).files["docs/product/standards/FRONTEND.md"] ?? "";
  const required = frontend.split("**正式な画面の承認**に必要な証拠")[1]?.split("\n\n")[1] ?? "";
  const line = required.split("\n").find(entry => entry.includes("画面幅・倍率")) ?? "";
  for (const item of items) assert.ok(line.includes(item), `FRONTEND の実測: ${item}`);
  assert.match(line, /`harness\/templates\/ui-measure\/`[^\n]*UI_RUNTIME_FIDELITY\.md[^\n]*「画面幅・倍率ごとの実測」/);
  const evidence = await read("harness/templates/evidence.md");
  const surface = evidence.split("## 利用者が使う面の確認")[1].split("\n## ")[0];
  assert.match(surface, /^- 画面幅・倍率ごとの実測（正式な画面承認の時。見出しと入力欄の整列・入力文字の見切れ・表の収まり。`harness\/templates\/ui-measure\/`）:$/m);
});

// 画面幅・倍率ごとの実測の雛形。判定の純関数を、ブラウザーで集めたのと同じ形の数値で確かめる。
// 新しい試験ファイルは配布一覧（tools/lib/distribution.mjs の OWNED_FILES）への追加が要るため、tools/ を変えないこの項目では配布済みの docs.test.mjs に置く。
const tolerances = { alignTolerancePx: 1, overflowTolerancePx: 0 };

// 正例: 見出しと入力欄の左端がそろい、入力欄に文字が収まり、表が容器の中にある（150% の CSS 幅 1280px を想定）。
function goodSample() {
  return {
    viewportWidth: 1280,
    alignment: [{ name: "顧客名", elements: [
      { selector: "#customer-name-label", rect: { left: 24, right: 120, top: 100, bottom: 120 } },
      { selector: "#customer-name", rect: { left: 24.4, right: 424, top: 124, bottom: 156 } },
    ] }],
    inputs: [{ name: "顧客名", selector: "#customer-name", found: true, scrollWidth: 398, clientWidth: 398 }],
    tables: [{ name: "明細", allowHorizontalScroll: false,
      container: { selector: "#detail-table-container", rect: { left: 24, right: 1256 }, scrollWidth: 1232, clientWidth: 1232 },
      table: { selector: "#detail-table", rect: { left: 24, right: 1256 } } }],
  };
}

test("ui-measure の雛形: 正例は 3 項目（見出しと入力欄の整列・入力文字の見切れ・表の収まり）とも合格する", () => {
  const result = judgeMeasurements(goodSample(), tolerances);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.pass, true);
  assert.deepEqual(Object.fromEntries(Object.entries(result.checks).map(([key, check]) => [key, check.status])), { alignment: "pass", clipping: "pass", tableFit: "pass" });
  assert.deepEqual(CHECKS, { alignment: "見出しと入力欄の整列", clipping: "入力文字の見切れ", tableFit: "表の収まり" });
});

test("ui-measure の雛形: 負例: 固定幅の入力欄が 150% で見切れる（scrollWidth > clientWidth）と、入力文字の見切れだけが不合格になる", () => {
  const sample = goodSample();
  // width: 160px の入力欄に長い顧客名を入れると、文字の幅 240px が欄の幅 160px を超える。
  sample.inputs = [{ name: "顧客名", selector: "#customer-name", found: true, scrollWidth: 240, clientWidth: 160 }];
  const result = judgeMeasurements(sample, tolerances);
  assert.equal(result.pass, false);
  assert.equal(result.checks.clipping.status, "fail");
  assert.equal(result.checks.alignment.status, "pass");
  assert.equal(result.checks.tableFit.status, "pass");
  assert.match(result.reasons.join("\n"), /入力文字の見切れ: 顧客名: 入力文字が 80px 見切れている（scrollWidth 240 > clientWidth 160/);
});

test("ui-measure の雛形: 負例: 見出しと入力欄の左端が許容差を超えてずれると、見出しと入力欄の整列だけが不合格になる", () => {
  const sample = goodSample();
  sample.alignment[0].elements[1].rect = { left: 32, right: 432, top: 124, bottom: 156 };
  const result = judgeMeasurements(sample, tolerances);
  assert.equal(result.pass, false);
  assert.equal(result.checks.alignment.status, "fail");
  assert.equal(result.checks.clipping.status, "pass");
  assert.equal(result.checks.tableFit.status, "pass");
  assert.match(result.reasons.join("\n"), /見出しと入力欄の整列: 顧客名: 左端が 8px ずれている（許容差 1px）/);
  // 許容差は引数で受け取る: 同じずれでも許容差 8px なら合格する。
  assert.equal(judgeMeasurements(sample, { alignTolerancePx: 8, overflowTolerancePx: 0 }).checks.alignment.status, "pass");
});

test("ui-measure の雛形: 負例: 表が容器をはみ出すと、表の収まりだけが不合格になる", () => {
  const sample = goodSample();
  sample.tables[0].table.rect = { left: 24, right: 1500 };
  sample.tables[0].container.scrollWidth = 1476;
  const result = judgeMeasurements(sample, tolerances);
  assert.equal(result.pass, false);
  assert.equal(result.checks.tableFit.status, "fail");
  assert.equal(result.checks.alignment.status, "pass");
  assert.equal(result.checks.clipping.status, "pass");
  assert.match(result.reasons.join("\n"), /表の収まり: 明細: 表が容器を 244px はみ出している/);
  // 容器が表示幅をはみ出すのも不合格。
  const wide = goodSample();
  wide.tables[0].container.rect = { left: 24, right: 1400 };
  wide.tables[0].table.rect = { left: 24, right: 1400 };
  assert.match(judgeMeasurements(wide, tolerances).reasons.join("\n"), /表の収まり: 明細: 容器が表示幅 1280px をはみ出している/);
});

test("ui-measure の雛形: 要素が見つからない・3 項目とも対象が無い・許容差が無い時は合格にしない", () => {
  const missing = goodSample();
  missing.alignment[0].elements[1].rect = null;
  missing.inputs[0] = { name: "顧客名", selector: "#customer-name", found: false };
  missing.tables[0].table.rect = null;
  const result = judgeMeasurements(missing, tolerances);
  assert.equal(result.pass, false);
  assert.deepEqual(Object.values(result.checks).map((check) => check.status), ["fail", "fail", "fail"]);
  const empty = judgeMeasurements({ viewportWidth: 1280, alignment: [], inputs: [], tables: [] }, tolerances);
  assert.equal(empty.pass, false);
  assert.match(empty.reasons.join("\n"), /3 項目とも測る対象が無い/);
  assert.throws(() => judgeMeasurements(goodSample(), {}), /alignTolerancePx/);
  assert.throws(() => judgeMeasurements(goodSample(), { alignTolerancePx: 1, overflowTolerancePx: -1 }), /overflowTolerancePx/);
});

test("ui-measure の雛形: spec の雛形と README に 3 項目の語・設定から値を受け取る記述・負例がある", async () => {
  const read = (path) => readFile(join(root, path), "utf8");
  const spec = await read("harness/templates/ui-measure/ui-measure.spec.ts");
  const readme = await read("harness/templates/ui-measure/README.md");
  for (const [name, text] of [["ui-measure.spec.ts", spec], ["README.md", readme]]) {
    for (const phrase of ["見出しと入力欄の整列", "入力文字の見切れ", "表の収まり", "UI_MEASURE_CONFIG", "HARNESS_EVIDENCE_DIR", "testOutputDir", "推定"]) assert.ok(text.includes(phrase), `${name}: ${phrase}`);
  }
  // spec: 先頭の定数か設定ファイルから画面幅・倍率・選択子を受け取り、page.evaluate で数値を集めて判定の純関数を呼ぶ。
  assert.match(spec, /const CONFIG: Config = \{[\s\S]*viewports:[\s\S]*zooms:[\s\S]*tolerance:[\s\S]*screens:/);
  assert.match(spec, /process\.env\.UI_MEASURE_CONFIG/);
  assert.match(spec, /import \{ judgeMeasurements \} from "\.\/measure\.mjs"/);
  assert.match(spec, /page\.evaluate\(/);
  assert.match(spec, /deviceScaleFactor: zoom/);
  assert.match(spec, /viewport\.width \/ zoom/);
  // README: 正式承認だけで求め、値は案件の画面設計で決め、証拠は previews[].evidence に残す。負例の節に 3 項目がある。
  assert.match(readme, /正式な画面承認の時だけ[^\n]*最初の配置の相談には求めません/);
  assert.match(readme, /値は案件ごとに画面設計で決める/);
  assert.match(readme, /`previews\[\]\.evidence`/);
  const negatives = readme.split("## 負例")[1] ?? "";
  for (const phrase of ["入力文字の見切れ", "150%", "scrollWidth", "見出しと入力欄の整列", "許容差", "表の収まり", "はみ出す"]) assert.ok(negatives.includes(phrase), `README の負例: ${phrase}`);
  // 雛形は値を固定しない: 判定の純関数に画面幅・倍率の値を書き込まない。
  const measure = await read("harness/templates/ui-measure/measure.mjs");
  assert.doesNotMatch(measure, /\b(?:1920|1366|1\.25|1\.5)\b/);
  assert.doesNotMatch(measure, /^import /m);
});

test("release-work 手順 7: 配備の結果の記録の置き場と項目を決め、PLATFORM_RULES と環境設計の雛形がそれを指す", async () => {
  const read = (path) => readFile(join(root, path), "utf8");
  // 正本と生成物の手順 7 の範囲（次の番号付きの手順か見出しの手前まで）に、置き場と項目がある。
  const canonical = await read("harness/skills/release-work/SKILL.md");
  const stepOf = (text) => {
    const start = text.search(/^7\. /m);
    if (start < 0) return "";
    const rest = text.slice(start + 3);
    const end = rest.search(/^(?:\d+\. |#)/m);
    return end < 0 ? rest : rest.slice(0, end);
  };
  const step = stepOf(canonical);
  assert.ok(step, "release-work: 手順 7 がある");
  assert.match(step, /work\/evidence\/deployments\/<時刻>-<配備先>-outcome\.md/, "手順 7: 置き場");
  for (const phrase of ["許可の記録", "結果", "観測時刻", "配備後の確認", "証拠の出所", "成功・失敗・未確認", "人の報告による"]) assert.ok(step.includes(phrase), `手順 7: ${phrase}`);
  assert.match(step, /exit 0 だけで成功にしない/, "手順 7: 終了コードだけで成功にしない");
  assert.doesNotMatch(canonical, /Deployment observation/, "release-work: live の提案の語を使わない");
  assert.match(canonical, /検証だけでは配備済みではない。[^\n]*手順 7 の記録/, "release-work: 配備済みと書く根拠は手順 7 の記録");
  for (const path of [".claude/skills/release-work/SKILL.md", ".github/skills/release-work/SKILL.md"]) {
    assert.equal(stepOf(await read(path)), step, `${path}: 手順 7 が正本と同じ`);
  }
  // 許可の記録の段落は「配備の結果ではありません」を保ち、結果の記録の置き場と release-work の手順 7 を指す。
  const platform = await read("docs/harness/operations/PLATFORM_RULES.md");
  const paragraph = platform.split("\n").find((line) => line.includes("配備の結果ではありません")) ?? "";
  assert.ok(paragraph, "PLATFORM_RULES: 許可の記録の段落に「配備の結果ではありません」がある");
  assert.match(paragraph, /work\/evidence\/deployments\/<時刻>-<配備先>-outcome\.md/, "PLATFORM_RULES: 結果の記録の置き場");
  assert.match(paragraph, /release-work[^\n]*手順 7/, "PLATFORM_RULES: release-work の手順 7 を指す");
  // 環境設計の雛形の注記が、配備の状態・確認日と証拠の列の根拠として結果の記録を指す。
  const environments = await read("harness/templates/product-environments.md");
  assert.match(environments, /^> [^\n]*配備の状態・確認日[^\n]*release-work[^\n]*手順 7[^\n]*work\/evidence\/deployments\/<時刻>-<配備先>-outcome\.md/m, "環境設計の雛形: 結果の記録を参照する注記");
});

test("task の手引きから task 単位の確認の「候補」が消え、作成時の受入 ID の検査と task coverage の説明がある", async () => {
  const tasks = await readFile(join(root, "docs/harness/operations/TASK_VISIBILITY.md"), "utf8");
  // task 単位の確認は正式なもの。「候補」の表記を残さない。
  assert.doesNotMatch(tasks, /候補のtask単位receipt/);
  assert.doesNotMatch(tasks, /^### task単位の独立確認（候補）/m);
  assert.match(tasks, /^### task単位の独立確認$/m);
  assert.match(tasks, /task単位receipt（下の節）/);
  // 作成時の検査: 無い ID は拒否、ID の無い done_when は通す、要件の状態は見ない。UTF-8 のような語も拾う。
  assert.match(tasks, /^### 作成時の受入 ID の検査$/m);
  assert.match(tasks, /done_when に受入 ID を書くと、作成時に要件の受入条件にあるかを確かめる（無い ID は拒否。ID の無い done_when は通す。要件の状態は見ない）/);
  assert.match(tasks, /`UTF-8` のような受入 ID でない語も拾う/);
  // 形 3 の要件では AC- で始まる語だけを受入 ID として拾う。
  assert.match(tasks, /要件が形 3 の文書（front matter に `doc_format: 3`）なら、受入 ID として拾うのは `AC-` で始まる語だけ/);
  assert.match(tasks, /`REQ-` で始まる語は、要件のまとまりの文書の表の行（受入条件の節の外）にあるかを確かめ、無ければ拒否する/);
  // task coverage: コマンド、返す欄、索引が無くても使える、cancelled だけの ID の扱い、読めない要件。
  assert.match(tasks, /^### 受入条件ごとの task の網羅（task coverage）$/m);
  assert.match(tasks, /^node tools\/harness\.mjs task coverage --session SESSION_ID$/m);
  for (const phrase of ["`withoutTasks`", "`onlyCancelled`", "案件索引（`work/project.json`）が無くても使える", "別の session の task も数える", "cancelled 以外の task が 1 つでも触れていれば", "`unreadable`", "終了コードは 0"]) assert.ok(tasks.includes(phrase), `TASK_VISIBILITY.md: ${phrase}`);
  // help の行もある。
  assert.match(await readFile(join(root, "tools/harness.mjs"), "utf8"), /^  task coverage --session ID /m);
});

// 案件に配る文書は、開発元だけに置く開発の文書（docs/development/。要件・調査・判断・設計メモ）にリンクしない。
// 案件では辿れないうえ、開発の経緯を案件へ渡さないため。読み手に要る要点は文書の中に書く。
// 同じ理由で、開発の項目の番号（HM-NNNN）と、開発の文書でしか定義されていない内部の ID（HIMP-・HARD-・HI-・PLC-・T03C・
// 旧い H-NN の行など）、開発元だけの証拠への案内（日付と英数字の名前の work/evidence/・work/reviews/ のパス）も配る文書に書かない
// （コードのコメントと試験名は別の扱い）。製品の例（判断記録・受入条件・要件の番号、日本語の名前の証拠のフォルダーなど）は対象外。
test("案件に配る文書は docs/development/ にリンクせず、配る文書へのリンクは辿れ、開発の項目の番号・内部の ID・開発元の証拠のパスを書かない", async () => {
  const { harnessManagedPath } = await import("../tools/lib/distribution.mjs");
  const { existsSync } = await import("node:fs");
  const source = await isHarnessSource(root);
  async function files(directory, pattern) {
    const found = [];
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) found.push(...await files(path, pattern));
      else if (entry.isFile() && pattern.test(entry.name)) found.push(path);
    }
    return found;
  }
  // knowledge は案件でも knowledge add が足すので、開発元だけで見る。README.md は案件の持ち物。
  const targets = [
    ...await files("docs/harness/operations", /\.md$/), ...await files("docs/harness/releases", /\.md$/), ...await files("docs/harness/design", /\.md$/),
    ...(source ? await files("docs/harness/knowledge", /\.md$/) : []), ...await files("docs/site", /\.html$/),
    ...await files("harness/skills", /^SKILL\.md$/), ...await files("harness/agents", /\.md$/), ...(await files("harness/templates", /\.(?:md|json)$/)).filter((path) => !path.includes("/starters/")),
    ...await files("harness/schemas", /\.json$/),
    "docs/USAGE.md", "ARCHITECTURE.md", "AGENTS.md", "CLAUDE.md", ...(source ? ["README.md"] : []),
  ];
  assert.ok(targets.length > 60, `照合の対象が少なすぎる: ${targets.length}`);
  assert.ok(targets.some((path) => path.startsWith("harness/schemas/")), "harness/schemas も照合する");
  const internalId = /\b(?:HIMP|HARD|HI|PLC|AOW|PUB|FIX)-\d|\bT0\d[A-Z]\b|^\| H-\d{2} |\bH-\d{2}〜H-\d{2}\b/gm;
  const developmentEvidence = /work\/(?:evidence|reviews)\/\d{4}-\d{2}-\d{2}-[A-Za-z0-9]/g;
  const linked = [], missing = [], numbered = [], internal = [], evidence = [];
  for (const path of targets) {
    const text = await readFile(join(root, path), "utf8");
    // コードの中（``` の塊と `…`）はリンクではない。
    const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
    for (const match of [...prose.matchAll(/\]\(([^)\s]+)\)/g), ...prose.matchAll(/(?:href|src)="([^"]+)"/g)]) {
      const target = match[1];
      if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(target)) continue;
      let relative = target.split("#")[0];
      try { relative = decodeURIComponent(relative); } catch { /* そのまま比べる */ }
      if (!relative) continue;
      const resolved = join(dirname(path), relative).replaceAll("\\", "/");
      if (/^docs\/development(?:\/|$)/.test(resolved) || /^docs\/harness\/(?:research|requirements|decisions)\//.test(resolved)) linked.push(`${path}: ${target}`);
      else if (harnessManagedPath(resolved) && !existsSync(join(root, resolved))) missing.push(`${path}: ${target}`);
    }
    const around = (match) => `${path}: ${text.slice(Math.max(0, match.index - 30), match.index + 20).replaceAll("\n", " ")}`;
    for (const match of text.matchAll(/\bHM-\d{4}\b/g)) numbered.push(around(match));
    for (const match of text.matchAll(internalId)) internal.push(around(match));
    for (const match of text.matchAll(developmentEvidence)) evidence.push(around(match));
  }
  assert.deepEqual(linked, [], "配る文書から開発元だけの文書へリンクしない。要点を文書の中に書く");
  assert.deepEqual(missing, [], "配る文書へのリンクが辿れない");
  assert.deepEqual(numbered, [], "配る文書に開発の項目の番号を書かない");
  assert.deepEqual(internal, [], "配る文書に、開発の文書でしか定義されていない内部の ID を書かない。意味の語に置き換える");
  assert.deepEqual(evidence, [], "配る文書に開発元だけの証拠のパスを書かない。「開発元の検証の記録」のように書く");
});

// ハーネスの公開の手順（旧 skill の publish-harness）と開発の手順書（HARNESS_DEVELOPMENT.md）は開発元だけに置き、案件へは配らない。
// 配る文書・skill・役割定義・依頼の振り分け・評価の課題から、それらへの案内を残さない（要る時は「開発元だけにある」と書く）。
test("配る文書・skill・役割定義・振り分けは、開発元だけにある公開の手順と開発の手順書を案内しない", async () => {
  async function files(directory, pattern) {
    const found = [];
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) found.push(...await files(path, pattern));
      else if (entry.isFile() && pattern.test(entry.name)) found.push(path);
    }
    return found;
  }
  const targets = [
    ...await files("docs/harness", /\.md$/), ...await files("docs/site", /\.html$/),
    ...await files("harness/skills", /\.md$/), ...await files("harness/agents", /\.md$/), ...await files("harness/templates", /\.(?:md|json)$/),
    ...await files(".claude/skills", /\.md$/), ...await files(".github/skills", /\.md$/),
    ...await files(".claude/agents", /\.md$/), ...await files(".github/agents", /\.md$/),
    ...await files(".claude/rules", /\.md$/), ...await files(".github/instructions", /\.md$/),
    "harness/router.json", "harness/evals/golden-tasks.json", "docs/USAGE.md", "ARCHITECTURE.md", "AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md",
  ];
  assert.ok(targets.length > 100, `照合の対象が少なすぎる: ${targets.length}`);
  const found = [];
  for (const path of targets) {
    const text = await readFile(join(root, path), "utf8");
    for (const match of text.matchAll(/publish-harness|HARNESS_DEVELOPMENT/g)) found.push(`${path}: ${text.slice(Math.max(0, match.index - 30), match.index + 30).replaceAll("\n", " ")}`);
  }
  assert.deepEqual(found, [], "外した公開の手順・開発の手順書を配る物から案内しない（要る時は「開発元だけにある」と書く）");
  // 改善の skill は案件でも使うので配り続ける。ハーネス本体の保守にだけ当たる段（開発の手順書・公開の guard・ハーネス自身の要件の書式）は持たない。
  const improve = await readFile(join(root, "harness/skills/improve-harness/SKILL.md"), "utf8");
  for (const phrase of ["guard-status", "install-hook", "requirements-acceptance", "docs/development/"]) assert.ok(!improve.includes(phrase), `improve-harness: ${phrase}`);
  assert.match(improve, /開発元だけにある/, "improve-harness: 保守にだけ当たる段は開発元だけにあると書く");
});

// 版の案内と検証状況は公開の読者に配る。変わったこと・互換性・移行の注意・確かめた範囲と制約に絞り、
// 内部の事情（全回帰の件数、独立レビューの回数、費用、開発の機械やツールの細かい版、開発元の記録への参照、開発の PR の番号）を書かない。
test("版の案内と検証状況に、公開の読者に要らない内部の事情を書かない", async () => {
  const targets = [...(await readdir(join(root, "docs/harness/releases"))).filter((name) => /^\d+\.\d+\.\d+\.md$/.test(name)).map((name) => `docs/harness/releases/${name}`), "docs/harness/operations/VALIDATION_STATUS.md"];
  assert.ok(targets.length >= 18, `照合の対象が少なすぎる: ${targets.length}`);
  const patterns = [
    [/全回帰[^。\n|]{0,24}?\d[\d,]*件/g, "全回帰の件数"],
    [/\d[\d,]*件のうち|合格 ?\d[\d,]*、|\d+ pass \/|全回帰 ?\d|\d[\d,]*成功|全\d[\d,]*試験/g, "試験の件数"],
    [/独立(?:の確認|レビュー)(?:を)?[（(]?\d+回|\d+回の独立/g, "独立レビューの回数"],
    [/\d+(?:\.\d+)?ドル|premium request/g, "費用"],
    // ハーネスの版（0.x）は対象外。ツールの版（1 以上で始まる）だけを見る。
    [/(?:Claude Code|Copilot CLI) ?[（(]?[1-9]\d*\.\d+\.\d+|Haiku \d|Sonnet \d/g, "ツール・モデルの細かい版"],
    [/開発元の(?:PC|[^。\n]{0,6}記録)|同じPC|source repository's/g, "開発元の機械・記録への参照"],
    [/\bPR \d+|next 宛て/g, "開発の PR・枝"],
  ];
  const found = [];
  for (const path of targets) {
    const text = await readFile(join(root, path), "utf8");
    for (const [pattern, label] of patterns) for (const match of text.matchAll(pattern)) found.push(`${path}: ${label}: ${text.slice(Math.max(0, match.index - 20), match.index + 30).replaceAll("\n", " ")}`);
  }
  assert.deepEqual(found, [], "版の案内・検証状況から内部の事情を外す");
});

test("案件の board の使い方に「要件の回答の頁」の節があり、見立ては最初の答えの後・受領の置き場・取り込みは CLI・守りと限界・控えの道との違いを書く", async () => {
  const text = await readFile(join(root, "docs/harness/operations/PROJECT_BOARD.md"), "utf8");
  assert.match(text, /^## 要件の回答の頁$/m);
  const section = text.split(/^## 要件の回答の頁$/m)[1].split(/^## /m)[0];
  for (const phrase of ["AI の見立ては最初の答えの後", "work/evidence/board/requirements/", "取り込みは CLI が書く", "--board-receipt", "Content-Security-Policy", "限界", "控えの道（file）との違い"]) {
    assert.ok(section.includes(phrase), phrase);
  }
});

// 形 3 の要件定義の手順: define-work に工程 1〜8（要件で言う段 1〜8）と画面で答える節があり、承認済みの決定と食い違う依頼では止まって人に聞く。
// 工程は番号付きの行にしない（手順 1〜8 の番号付きの行を固定する試験があるため）。生成物は正本と同じ節を持つ（統合の後に agent-assets:sync で作る）。
test("define-work に形 3 の要件定義の節があり、工程 1〜8・画面で答える節・食い違いで止まる決まりを書き、生成物も同じ節を持つ", async () => {
  const read = path => readFile(join(root, path), "utf8");
  const sectionOf = text => {
    const start = text.indexOf("\n## 形 3 の要件定義（段 2・3 の依頼）\n");
    if (start < 0) return "";
    const rest = text.slice(start + 1);
    const end = rest.slice(3).search(/^## /m);
    return end < 0 ? rest : rest.slice(0, end + 3);
  };
  const define = await read("harness/skills/define-work/SKILL.md");
  const section = sectionOf(define);
  assert.ok(section, "define-work: 形 3 の要件定義の節がある");
  assert.match(section, /^### 工程（要件で言う段 1〜8。依頼の大きさの段とは別）$/m);
  assert.match(section, /^### 人が画面で答える$/m);
  // 工程 1〜8 は「- 工程 N 名前:」の箇条で、要件の段の名前の順に並ぶ。
  const names = ["依頼", "候補の全体", "聞き取り", "書くたびの検査", "批評", "試作と文書の分け", "承認", "承認の後の変更"];
  assert.deepEqual(section.split("\n").filter(line => /^- 工程 \d /.test(line)).map(line => line.match(/^- 工程 (\d) ([^:]+):/)?.slice(1).join(" ")), names.map((name, index) => `${index + 1} ${name}`));
  // 段 1 は形 3 を使わず、段 2・3 は --tier で作る。
  assert.match(section, /段 1 は小さな修正[^\n]*形 3 を使わない/);
  assert.match(section, /`--tier 2` か `--tier 3`[^\n]*`doc_format: 3`/);
  // 実在するコマンドで書く。
  for (const phrase of ["requirements id --kind", "requirements views --tier 2|3 --write", "requirements check --tier 2|3", "requirements import --tier 2|3 --file", "intake question add --id ID", "intake approve --id ID --via chat --quote", "node tools/harness.mjs board", "approval-scope-changed", "answer-not-reflected"]) {
    assert.ok(section.includes(phrase), `define-work の形 3 の節: ${phrase}`);
  }
  // 批評は別の文脈の読み手が出し、人には人にしか答えられない物だけを持って行く。
  assert.match(section, /^- 工程 5 批評: [^\n]*別の文脈の読み手[^\n]*これだけで作れるか[^\n]*この画面だけで答えられるか[^\n]*人にしか答えられない[^\n]*3 つ目だけ/m);
  // 聞き方: 1 回の画面の上限（10 問）は重い問いの数に当て、入りきらない重い問いは次の回に回して承認を止めたまま。答えの無い問いは「確かめていない」。
  assert.match(section, /1 回の画面の上限（10 問）は重い問いの数に当て、軽い行の印は数えない。入りきらない重い問いは次の回に回し、承認を止めたままにする（落とさない）/);
  assert.match(section, /「確かめていない」と数え/);
  // 承認の後の変更: 変更の記録の置き場と節、取り出しで読む範囲、食い違いでは止まって人に聞く。
  const change = section.split("\n").find(line => line.startsWith("- 工程 8 承認の後の変更:")) ?? "";
  assert.match(change, /`docs\/product\/requirements\/変更\/NNNN-<題>\.md`[^\n]*`part: 変更`[^\n]*`## 依頼の原文`・`## 何を変えるか`・`## 触れる ID`/);
  assert.match(change, /`表示\/取り出し-<まとまり>\.md`/);
  assert.match(change, /承認済みの決定と新しい依頼が食い違ったら、依頼を古い決定に黙って合わせず、止まって、どちらを変えるか人に聞く/);
  // 画面で答える節: 画面の作り方・渡し方（主の道と控えの道）・取り込んだ後の反映と点検。会話で重い問いに答えさせない。
  const screen = section.split(/^### 人が画面で答える$/m)[1] ?? "";
  for (const heading of ["- 画面の作り方:", "- 渡し方（主の道）:", "- 渡し方（控えの道）:", "- 取り込んだ後の反映と点検:"]) assert.ok(screen.includes(heading), `画面で答える節: ${heading}`);
  assert.match(screen, /会話で重い問いに答えさせない/);
  assert.match(screen, /書き出しや受領を AI が作らない/);
  // 形 2 の手で写す指示は残し、形 3 では取り込みの CLI が回答の記録へ足すと続ける。
  assert.match(define, /`intake answer` は回答を[^\n]*質問台帳[^\n]*本文の該当箇所[^\n]*書き換えて反映[^\n]*形 3 の要件では、人の答えは取り込みの CLI（`requirements import`）が回答の記録へ足し/);
  // --tier の案内は define-work だけが持つ。orchestrate-work は段 1 の依頼でも読むので、形 3 の話を足さない（段 1 の手順の案内の字数を増やさない）。
  const orchestrate = await read("harness/skills/orchestrate-work/SKILL.md");
  assert.match(orchestrate, /intake create --title "\.\.\." --summary "\.\.\."` で要件の問いを出して答えを待つ。問いを出したらそのターンを終え/);
  assert.doesNotMatch(orchestrate, /--tier|形 3|doc_format/);
  // 生成物（Claude Code・Copilot 用の写し）も同じ節を持つ。
  for (const path of [".claude/skills/define-work/SKILL.md", ".github/skills/define-work/SKILL.md"]) {
    assert.equal(sectionOf(await read(path)), section, `${path}: 形 3 の要件定義の節が正本と同じ`);
  }
});

// 新しい製品の要件定義は問いを出して止まる: 入口と手順の文に「問いを出したらターンを終える」と「答えの前に設計の中身を書かない」があり、
// 問いの数を減らす向きの元の文（重要な質問だけ・上位 5 件ほど・重要な未回答だけ・10 問・30 分まで など）が残っていない。
test("define-work・orchestrate-work・build-work・AGENTS.md・Copilot の入口・案内の文書は、問いを出したらターンを終え、答えの前に設計の中身を書かないと書き、問いを減らす元の文を持たない", async () => {
  const read = path => readFile(join(root, path), "utf8");
  const stopAfterQuestions = ["harness/skills/define-work/SKILL.md", "harness/skills/orchestrate-work/SKILL.md", "harness/skills/build-work/SKILL.md", "AGENTS.md", ".github/copilot-instructions.md",
    "docs/harness/operations/OPERATING_MODEL.md", "docs/USAGE.md"];
  for (const path of stopAfterQuestions) {
    const text = await read(path);
    assert.match(text, /そのターンを終え/, `${path}: 問いを出したらターンを終える`);
    assert.match(text, /答えの前に[^\n]*機能設計・画面設計・テスト仕様/, `${path}: 答えの前に設計の中身を書かない`);
  }
  // define-work は手順 4 と形 3 の工程 3 の両方に書き、設計の雛形はそのまま、要件の正本の組の雛形の行は回答の画面を渡す前に埋めると書く。
  const define = await read("harness/skills/define-work/SKILL.md");
  const step4 = define.split(/^4\. /m)[1].split(/^5\. /m)[0];
  const fillBracket = "（機能設計・画面設計・テスト仕様の雛形はそのまま。要件の正本の組の雛形の行は、回答の画面を渡す前に AI の案で埋め、`requirements check` の AI が埋める物を 0 件にする）";
  assert.ok(step4.includes(`問いを出したら（回答の画面を渡したら）そのターンを終える。答えの前に、機能設計・画面設計・テスト仕様・審判の中身を書かない${fillBracket}`), "define-work 手順 4 の括弧");
  const process3 = define.split("\n").find(line => line.startsWith("- 工程 3 聞き取り:")) ?? "";
  assert.ok(process3.includes(`問いを出したら（回答の画面を渡したら）そのターンを終える。答えの前に、機能設計・画面設計・テスト仕様・審判の中身を書かない${fillBracket}`), "define-work 工程 3 の括弧");
  assert.ok((await read("harness/skills/orchestrate-work/SKILL.md")).includes(`答えの前に機能設計・画面設計・テスト仕様・審判の中身を書かない${fillBracket}`), "orchestrate-work の括弧");
  for (const path of ["harness/skills/define-work/SKILL.md", "harness/skills/orchestrate-work/SKILL.md"]) assert.doesNotMatch(await read(path), /`intake create` が作る雛形はそのまま/, `${path}: 前の括弧が残らない`);
  // 工程 7（承認）も、人に聞く物と、回答の画面を渡す前に AI が埋める物を分けて書く（止める物をまとめて「AI が埋めない」と書かない）。
  const process7 = define.split("\n").find(line => line.startsWith("- 工程 7 承認:")) ?? "";
  assert.ok(process7.includes("承認を止める未決・重い問い・印の無い重い前提は AI が埋めず、画面で人に答えてもらう。雛形の行の残り・非機能の観点・答える人は、回答の画面を渡す前に AI が埋める。"), "define-work 工程 7 の分け方");
  assert.ok(!process7.includes("止める物を AI が埋めず"), "define-work 工程 7 に前の文が残らない");
  // 常に読まれる入口（AGENTS.md・Copilot の入口）にも、回答の画面を渡す前に雛形を埋める 1 句。
  for (const path of ["AGENTS.md", ".github/copilot-instructions.md"]) {
    assert.ok((await read(path)).includes("要件の正本の組の雛形の行は、回答の画面を渡す前に AI の案で埋める（`requirements check` の AI が埋める物を 0 件にする）。"), `${path}: 雛形を埋めてから渡す`);
  }
  // 問いを減らす向きではなく、落とさず負荷を下げる向きの文。いつ画面で聞くかの基準（未決 3 件以上・重い問い・見比べる物）。
  for (const text of [step4, process3]) assert.match(text, /軽い問いに仮の答え（おすすめ）を置く・重い順に並べる・回を分ける、で下げる/);
  assert.match(step4, /未決が 3 件以上、重い問いが 1 件でも、または流れ・画面を見比べる物がある時は、回答の画面/);
  assert.match(define, /^description: [^\n]*要件の問いを出して答えを待ち/m);
  // 入口の言い換え: 「たたき台を作る」を「要件の問いを出して答えを待つ」へ。
  for (const path of ["harness/skills/orchestrate-work/SKILL.md", "harness/skills/build-work/SKILL.md"]) assert.match(await read(path), /要件の問いを出して答えを待つ/, path);
  // 問いを減らす元の文が残っていない（hook の案内と調査の索引の文も含む）。
  const reducing = [/結果を変える重要な質問だけ/, /上位 5 件ほど/, /重要な未回答だけ/, /10 問・30 分まで/, /業務判断だけを質問/, /判断が必要な点だけを質問/, /が変わる時だけ質問する/, /1回の短い会話にまとめる/,
    /(?:要件|設計)[^\n。]{0,20}のたたき台を作/, /define-work の案で人の判断を待つ/];
  const reducingTargets = [...stopAfterQuestions, "docs/harness/operations/DOCUMENTATION_STANDARD.md", "docs/harness/operations/SETUP_WALKTHROUGH.md", "tools/lib/workloads.mjs", "tools/agent-hook.mjs"];
  for (const path of reducingTargets) {
    const text = await read(path);
    for (const pattern of reducing) assert.doesNotMatch(text, pattern, `${path}: ${pattern}`);
  }
  // 生成物（Claude Code・Copilot 用の写し）も同じ文を持つ（agent-assets:sync で作る）。
  for (const provider of [".claude", ".github"]) {
    for (const skill of ["define-work", "orchestrate-work", "build-work"]) {
      const copy = await read(`${provider}/skills/${skill}/SKILL.md`);
      assert.match(copy, /そのターンを終え/, `${provider}: ${skill}`);
      for (const pattern of reducing) assert.doesNotMatch(copy, pattern, `${provider}: ${skill}: ${pattern}`);
    }
  }
});

// 運用の文書の形 3 の節: 案件の索引との関係、更新での扱い、board の回答の頁の守り、コマンド一覧。
test("運用の文書に形 3 の要件の節があり、索引との関係・更新での扱い・回答の頁の守り・コマンドを書く", async () => {
  const read = path => readFile(join(root, path), "utf8");
  const sectionOf = (text, heading) => text.split(new RegExp(`^${heading}$`, "m"))[1]?.split(/^## /m)[0] ?? "";
  // 案件の索引: 関係は正本の下流の行に 1 回だけ書き、索引の relations に写さない。表示と点検は requirements の道具。
  const index = await read("docs/harness/operations/PROJECT_INDEX.md");
  assert.match(index, /^## 形 3 の要件との関係$[\s\S]*^## 費用・互換性・未実装$/m);
  const relation = sectionOf(index, "## 形 3 の要件との関係");
  for (const phrase of ["`doc_format: 3`", "下流の側の行に 1 回だけ", "`relations` に写しません", "requirements views --tier 2|3 --write", "docs/product/requirements/表示/", "requirements check --tier 2|3", "任意のまま", "harness:item", "形 3 の正本の表は読みません", "approval-scope-changed"]) {
    assert.ok(relation.includes(phrase), `PROJECT_INDEX の形 3 の節: ${phrase}`);
  }
  // 安全な更新: 更新は形を移さない。新しい雛形は新しい依頼にだけ効く。設計書の形は 2 と 3 を今の形と数え、表示を数えない。作り直しの対象外。
  const safe = await read("docs/harness/operations/SAFE_LOCAL_UPDATE.md");
  assert.match(safe, /^## 更新後の検査とレポート$[\s\S]*^## 形 3 の要件の扱い$[\s\S]*^## 更新のcommit$/m);
  const handling = sectionOf(safe, "## 形 3 の要件の扱い");
  for (const phrase of ["更新は形を移しません", "`docs/product/` に触れない", "intake create --tier 2|3", "新しい依頼にだけ効きます", "`doc_format: 2` と `doc_format: 3`", "docs/product/requirements/表示/", "設計書に数えません", "requirements check --tier 2|3", "docs reformat-plan", "対象になりません"]) {
    assert.ok(handling.includes(phrase), `SAFE_LOCAL_UPDATE の形 3 の節: ${phrase}`);
  }
  assert.match(safe, /^- 設計書の形: [^\n]*`doc_format: 2` か `doc_format: 3`/m);
  // board の回答の頁の守りは、待ち受けが 127.0.0.1 だけであることを含む。
  const board = await read("docs/harness/operations/PROJECT_BOARD.md");
  const answer = sectionOf(board, "## 要件の回答の頁");
  assert.match(answer, /^- 守り: [^\n]*127\.0\.0\.1 だけ/m);
  // コマンド一覧: 形 3 の節に requirements の 4 つと --tier・問いの追加がある。
  const cli = await read("docs/harness/operations/CLI_REFERENCE.md");
  assert.match(cli, /^### 形 3 の要件（段 2・3 の依頼）$/m);
  for (const line of [/^node tools\/harness\.mjs intake create [^\n]*--tier 2$/m, /^node tools\/harness\.mjs requirements id --kind /m, /^node tools\/harness\.mjs requirements views --tier 2 --write$/m, /^node tools\/harness\.mjs requirements check --tier 2$/m, /^node tools\/harness\.mjs requirements import --tier 2 --file /m, /^node tools\/harness\.mjs intake question add --id /m]) {
    assert.match(cli, line);
  }
  // 文書のコマンドは help に実在する。
  const harness = await read("tools/harness.mjs");
  for (const line of [/^  intake create [^\n]*\[--tier 2\|3/m, /^  requirements id --kind /m, /^  requirements views --tier 2\|3 \[--write\]/m, /^  requirements check --tier 2\|3/m, /^  requirements import --tier 2\|3 --file /m, /^  intake question add --id ID --question TEXT/m]) {
    assert.match(harness, line);
  }
});

test("要件定義を形 3 へ移す手順書に節があり、作り直しの手順書・更新の手順書・コマンド一覧・文書標準と skill から指される", async () => {
  const read = (path) => readFile(join(root, path), "utf8");
  const guide = await read("docs/harness/operations/REQUIREMENTS_MIGRATION.md");
  for (const heading of ["いつ使うか", "移さない物", "前提と順番", "1. 計画を作る", "2. 利用者の了承を得る", "3. 書き直す", "4. 照合する", "5. 照合の後に独立レビューを受ける", "6. 確定する", "7. 確定の後", "限界"]) {
    assert.match(guide, new RegExp(`^## ${heading.replace(/\./g, "\\.")}$`, "m"), heading);
  }
  // 手順の要点: 3 つの入口、下書きを写してから書く、移した先は path#節、出どころの形、合意待ち、穴は AI が埋めない、照合の後の独立レビューで種類を比べる、表示の作り直し、会話での記録し直し。
  for (const expected of [/node tools\/harness\.mjs docs migrate-plan/, /node tools\/harness\.mjs docs migrate-check --plan/, /node tools\/harness\.mjs docs migrate-apply --plan/, /`--design`/,
    /下書きの組[^\n]*`docs\/product\/requirements\/` へ写してから書き直す/, /`path#節`/, /「移行（第 N 回の M 行目）」/, /「合意待ち」/, /AI が中身を埋めずに[^\n]*「穴」/,
    /「種類」と移した先の節を旧と比べる/, /requirements views --tier 2\|3 --write/, /前提の台帳の分類/, /主に読むまとまり/, /案件の会話で利用者の 1 回の了承/, /AI が代わりに記録を作らない/,
    /依頼ごとの設計書（`<機能名>-機能設計\.md` など）は、移した後もそのまま読まれる。ID ごとの設計の文書[^\n]*へ移す道具は無い/, /ID ごとの設計書にするには、ここの手順で要件を形 3 へ移す/, /\[設計書の作り直し\]\(DOCUMENT_REFORMAT\.md\)/, /上限 1,000,000/]) assert.match(guide, expected);
  // 移さない物の表に、道具が外す場合（ベンチマーク・依頼の記録が 2 件以上）がある。--tier の例は段を決め打ちせず、省いた時の段を書く。
  assert.match(guide, /^\| 依頼の記録が 2 件以上ある要件定義 \| どの承認に結ぶか決まらない/m);
  assert.match(guide, /^\| ベンチマーク（`<機能名>-ベンチマーク\.md`） \| [^\n]*形 3 にせず形 2 のまま置く/m);
  assert.match(guide, /docs migrate-check --plan [^\n]* --tier 2\|3$/m);
  assert.match(guide, /docs migrate-apply --plan [^\n]* --tier 2\|3$/m);
  assert.match(guide, /`--tier`（2 か 3）は、省くと[^\n]*段のある依頼の記録のうち作った時刻が最も新しい物の段を使い[^\n]*段のある依頼の記録が無い時だけ[^\n]*渡す必要がある/);
  assert.doesNotMatch(guide, /--tier 2(?!\|)/, "--tier の例を段 2 に決め打ちしない");
  // 配る文書に開発元だけの文書のパスと項目の ID を書かない。
  assert.doesNotMatch(guide, /docs\/development\/|HM-\d{4}/);
  const link = /\]\(REQUIREMENTS_MIGRATION\.md\)/;
  for (const path of ["DOCUMENT_REFORMAT.md", "SAFE_LOCAL_UPDATE.md", "CLI_REFERENCE.md", "DOCUMENTATION_STANDARD.md"]) assert.match(await read(`docs/harness/operations/${path}`), link, path);
  const cli = await read("docs/harness/operations/CLI_REFERENCE.md");
  for (const command of ["migrate-plan", "migrate-check --plan", "migrate-apply --plan"]) assert.match(cli, new RegExp(`node tools/harness\\.mjs docs ${command}`), command);
  const skillLink = /\]\(\.\.\/\.\.\/\.\.\/docs\/harness\/operations\/REQUIREMENTS_MIGRATION\.md\)/;
  const update = await read("harness/skills/update-harness/SKILL.md");
  assert.match(update, skillLink);
  assert.match(update, /形 3 の正本の組へ移す道もある[^\n]*更新の中では移さず、別の作業として利用者に提案する/);
  const define = await read("harness/skills/define-work/SKILL.md");
  assert.match(define, /^- 工程 1 依頼: [^\n]*既存の機能の要件定義が旧形式か形 2 なら[^\n]*形 3 へ移すこと[^\n]*REQUIREMENTS_MIGRATION\.md[^\n]*別の作業として利用者に提案する/m);
  assert.match(define, skillLink);
});

// 試作の画面の渡し方: 会話では Markdown のリンク、形 3 では回答の頁の「試作の画面を開く」。HTML と会話の使い分け、画面設計の経路。
test("試作の画面の渡し方: mock-ui・define-work・文書標準・画面設計の雛形・board の使い方に、会話のリンクと回答の頁の試作のリンクと HTML と会話の使い分けがある", async () => {
  const read = path => readFile(join(root, path), "utf8");
  // mock-ui: 配置の相談の手順 4（見せる所）の字下げの段落に、リンクの形・コード表記で囲まない・確かめてほしいこと・形 3 の記録・起動のコマンド。
  const mock = await read("harness/skills/mock-ui/SKILL.md");
  assert.deepEqual(mock.split("\n").filter(line => /^## /.test(line)), ["## 既存画面の小さな見た目の変更（修正の大きさ「小」）", "## 配置・動きを段階的に相談する", "## 指標・切り口の手動プロトタイプ", "## 操作の確認と正式な承認", "## アプリの初期化が必要な時だけ"], "mock-ui の節は足さない");
  const consult = mock.split("## 配置・動きを段階的に相談する")[1].split("\n## ")[0];
  const step4 = consult.split(/^4\. /m)[1].split(/^5\. /m)[0];
  const show = step4.split("\n").find(line => /^ {3}\S/.test(line) && line.includes("Markdown のリンク")) ?? "";
  for (const phrase of ["`[画面の名前（画面 ID）](http://localhost:ポート/経路)`", "URL をコード表記（バッククォート）で囲まない", "どの画面をどの順に見るか", "何を確かめてほしいか", "形 3 の要件がある時は `node tools/harness.mjs requirements prototype set --screen UI-NN --url http://localhost:ポート/経路`", "「board の回答の頁からも開けます」", "起動のコマンド"]) assert.ok(show.includes(phrase), `mock-ui の手順 4: ${phrase}`);
  // define-work: 画面で答える節に、HTML と会話の使い分けと、試作を見て決める問いのリンク。
  const define = await read("harness/skills/define-work/SKILL.md");
  const screen = define.split(/^### 人が画面で答える$/m)[1] ?? "";
  const choose = screen.split("\n").find(line => line.startsWith("- HTML と会話の使い分け:")) ?? "";
  for (const phrase of ["人と認知を合わせること", "1 件だけの単純な問いで文字で足りる物は、会話で聞いてよい", "重い問いは除く", "形 3 では、会話で聞いた答えも正本に入れる前に画面で本人に確かめる（下の守ること）", "取り違えやすい物", "入力の手間", "見比べる物は HTML で聞く", "業務の流れ・画面の移り変わりの図", "比べる絵"]) assert.ok(choose.includes(phrase), `define-work の使い分け: ${phrase}`);
  const prototype = screen.split("\n").find(line => line.startsWith("- 試作を見て決める問い:")) ?? "";
  for (const phrase of ["回答の頁から試作を開けるようにする", "`node tools/harness.mjs requirements prototype set --screen UI-NN --url http://localhost:ポート/経路`", "「試作の画面を開く」", "Markdown のリンク"]) assert.ok(prototype.includes(phrase), `define-work の試作のリンク: ${phrase}`);
  // 文書標準: 言葉に使い分け、画面設計の行に画面ごとの経路。
  const standard = await read("docs/harness/operations/DOCUMENTATION_STANDARD.md");
  const words = standard.split(/^## 言葉$/m)[1].split(/^## /m)[0];
  assert.match(words, /^- HTML と会話の使い分け: 人に HTML で確かめる目的は、人と認知を合わせること。1 件だけの単純な問いで文字で足りる物は、会話で聞いてよい（重い問いは除く）。[^\n]*取り違えやすい物[^\n]*HTML で聞き[^\n]*図と比べる絵を使う。$/m);
  const uiRow = standard.split("\n").find(line => line.startsWith("| 機能ごと | `docs/product/ui/<機能名>-画面設計.md` |")) ?? "";
  assert.ok(uiRow.includes("画面ごとの経路（開き方）"), "文書標準の画面設計の行に経路");
  // 画面設計の雛形: 列名と開き方の 1 行。
  const template = await read("harness/templates/product-ui.md");
  assert.match(template, /^\| 画面・状態 \| 確認に使う画面・部品・経路 \| 合意した配置・動き \| 未決・次に確認すること \| 正式な承認 \|$/m);
  assert.match(template, /^開き方: アプリの起動のコマンドと、画面ごとの経路（例 `\/orders`）を書く。ホストとポートは PC ごとに違うので、押せるリンクは会話と board の回答の頁で渡す。$/m);
  // board の使い方: 要件の回答の頁に、試作のリンクの欄・許す宛先・守り・CLI と、緩める物・緩めない物・失う物・見直す条件。
  const board = await read("docs/harness/operations/PROJECT_BOARD.md");
  const answer = board.split(/^## 要件の回答の頁$/m)[1].split(/^## /m)[0];
  for (const phrase of ["- 試作の画面を開く:", "requirements prototype set --screen <画面 ID> --url <URL>", "requirements prototype clear", "requirements prototype show", "`target=\"_blank\"`・`rel=\"noopener noreferrer\"`", "URL の全文", "記録が無ければ欄を出さない", ".harness/runtime/prototype-links.json",
    "  - 許す宛先: http か https で、host が `localhost`・`127.0.0.1`・`[::1]` の物だけ", "利用者名とパスワード・クエリ（`?`）・`#`・2,048 字を超える物", "`javascript:`・`data:`・`file:`",
    "  - 守り: CLI が記録する時と、board が頁へ返す時（`/api/requirements/prototypes`", "外した数と理由を頁に出す", "頁の JS も scheme と host を確かめてから href を付ける",
    "  - 緩める物と緩めない物:", "`Content-Security-Policy` の値", "`Referrer-Policy: no-referrer`", "file の控え", "JS のコードに URL の文字を書かない",
    "  - 失う物:", "GET で状態を変えるなら", "POST と合言葉で守られている", "  - 見直す条件: 手元のサービスへの GET で意図しない変更が起きた例が 1 件でも出た時。"]) assert.ok(answer.includes(phrase), `PROJECT_BOARD の要件の回答の頁: ${phrase}`);
  // 実装が書いた形で host を確かめることを、board の使い方の許す宛先とコマンド一覧の行に書く。
  const writtenHost = "host は書いた文字のまま `localhost`・`127.0.0.1`・`[::1]`（大文字と小文字は問わない）。`127.1` などの別の書き方、空白・制御文字・`\\` は断る。";
  assert.ok((answer.split("\n").find(line => line.startsWith("  - 許す宛先:")) ?? "").includes(writtenHost), "PROJECT_BOARD の許す宛先: 書いた形の host");
  const cliLine = (await read("docs/harness/operations/CLI_REFERENCE.md")).split("\n").find(line => line.startsWith("- `requirements prototype set --screen UI-NN --url URL | clear | show`:")) ?? "";
  assert.ok(cliLine.includes(writtenHost), "CLI_REFERENCE の requirements prototype の行: 書いた形の host");
  // 生成物（Claude Code・Copilot 用の写し）も正本と同じ段落を持つ（agent-assets:sync で作る）。
  for (const provider of [".claude", ".github"]) {
    assert.ok((await read(`${provider}/skills/mock-ui/SKILL.md`)).includes(show), `${provider}: mock-ui の手順 4 の段落`);
    const copy = await read(`${provider}/skills/define-work/SKILL.md`);
    for (const line of [choose, prototype]) assert.ok(copy.includes(line), `${provider}: define-work の ${line.slice(0, 20)}`);
  }
});

test("承認した範囲の確かめ: 関門 requirement-scope を CLI の案内・define-work の工程 8・schema に書き、provider の写しにも同じ文がある。board のボタンの関門には入れない", async () => {
  const reference = await readFile(join(root, "docs/harness/operations/CLI_REFERENCE.md"), "utf8");
  assert.match(reference, /`approval page --session ID --gate requirement-scope --write`/);
  assert.match(reference, /会話の経路だけで、board のボタンはありません/);
  const skill = await readFile(join(root, "harness/skills/define-work/SKILL.md"), "utf8");
  const line = skill.split("\n").find((text) => text.startsWith("- 工程 8 承認の後の変更"));
  assert.match(line, /approval page --session <先の作業記録> --gate requirement-scope --write/);
  for (const provider of [".claude", ".github"]) {
    const copy = await readFile(join(root, provider, "skills/define-work/SKILL.md"), "utf8");
    assert.ok(copy.includes(line), `${provider}: define-work の工程 8 の写し`);
  }
  const schema = JSON.parse(await readFile(join(root, "harness/schemas/approval.schema.json"), "utf8"));
  assert.ok(schema.properties.gate.enum.includes("requirement-scope"));
  for (const key of ["basedOn", "scopeDiff", "confirmedKeys", "previousConfirmation"]) assert.ok(Object.hasOwn(schema.properties, key), key);
  // gate が requirement-scope の時だけ、範囲の確かめの欄を必須にする（検証器の if / then）。ほかの関門には求めない。
  assert.deepEqual(schema.then.required.filter((key) => ["basedOn", "scopeDiff", "confirmedKeys", "previousConfirmation", "route"].includes(key)).sort(), ["basedOn", "confirmedKeys", "previousConfirmation", "route", "scopeDiff"]);
  const base = { schemaVersion: 1, sessionId: "S-1", decision: "approved", actor: "user", evidence: "work/evidence/x.md", decidedAt: "2026-12-05T00:00:00Z" };
  assert.deepEqual(validateSchema(schema, { ...base, gate: "ui-mock" }), []);
  assert.ok(validateSchema(schema, { ...base, gate: "requirement-scope" }).includes("$: missing basedOn"));
  assert.ok(validateSchema({ if: { required: ["gate"] } }, {}).includes("$: if and then must be used together"));
  const { BUTTON_GATES } = await import("../tools/lib/project-board-gates.mjs");
  const { PAGE_GATES } = await import("../tools/lib/approval.mjs");
  assert.ok(PAGE_GATES.includes("requirement-scope") && !BUTTON_GATES.includes("requirement-scope"));
});
