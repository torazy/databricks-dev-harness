#!/usr/bin/env node
// 案件の作成から依存の導入までを 1 コマンドで行う入口。
// 取得先（ハーネスを置くフォルダー）はこの script の 2 つ上で、--source は取らない。
// 配布物の形（<版>/manifest.json と <版>/files/tools/new-project.mjs）から起動した時は <版> を取得先にする
// （create-project の --source LOCAL_RELEASE と同じ扱い。readCreationSource は manifest.json のある形を受け付ける）。
// 段: 1. createProject  2. 案件の tools/harness.mjs setup  3. npm ci。GitHub・Databricks には接続しない。
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { lstat, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readCreationSource } from './lib/distribution.mjs';
import { createProject, isProjectName } from './lib/project-creation.mjs';
import { isHarnessSource } from './lib/project-presence.mjs';
import { assertUnlinkedPath } from './lib/scaffold-output.mjs';
import { commandResult } from './lib/shared.mjs';

const scriptRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const source = basename(scriptRoot) === 'files' && await exists(join(dirname(scriptRoot), 'manifest.json')).catch(() => false)
  ? dirname(scriptRoot)
  : scriptRoot;
// 試験用: npm の段を差し替える JS ファイルのパス（process.execPath で起動する）。利用者は設定しない。
const NPM_OVERRIDE = 'HARNESS_NEW_PROJECT_NPM_CLI';
// setup・npm ci は負荷や回線しだいで長くかかる（既存の試験は setup 1 回に 300 秒を見込む）。
const SETUP_TIMEOUT_MS = 15 * 60_000;
const NPM_TIMEOUT_MS = 30 * 60_000;
const STAGES = ['案件のファイルを作る', 'setup を実行する', '依存を導入する（npm ci）'];

const HELP = `新しい案件を作り、setup と依存の導入（npm ci）までを 1 回で行います。

書き方（Windows PowerShell・Git Bash・macOS・Linux で同じ）:
  node <ハーネスを置くフォルダー>/tools/new-project.mjs --target <案件を作るフォルダー> [--name <案件名>]
  node <ハーネスを置くフォルダー>/tools/new-project.mjs --help

値の意味:
  <ハーネスを置くフォルダー>  ハーネスを git clone した（または取得した）フォルダー
  <案件を作るフォルダー>      まだ無いフォルダー（空のフォルダーも使いません）。親のフォルダーが無ければ作ります
  <案件名>                    英小文字で始まり、英小文字・数字・ハイフンからなる 1〜63 文字の名前。省くと <案件を作るフォルダー> のフォルダー名

すること:
  [1/3] 案件のファイルを作る（tools/create-project.mjs と同じ。ハーネスの作業記録は持ち込まない。親のフォルダーが無ければ先に作る）
  [2/3] 案件のフォルダーで node tools/harness.mjs setup --project-name <案件名> --skip-agent-skills を実行する
  [3/3] 案件のフォルダーで npm ci --ignore-scripts --no-audit --no-fund を実行する

しないこと:
  GitHub・Databricks には接続しません（--profile・--host は受け付けません）。
  Databricks への接続は、作った後に案件のフォルダーで setup を --profile・--host 付きで実行します。
  ハーネスのフォルダーには書きません。既にある案件は作り直しません（更新は docs/harness/operations/SAFE_LOCAL_UPDATE.md）。`;

class Stop extends Error {}
const quote = (path) => `"${path}"`;

function parseArguments(args) {
  if (args.length === 1 && args[0] === '--help') return { help: true };
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (flag === '--profile' || flag === '--host') throw new Stop(`${flag} は受け付けません。Databricks への接続は、作った後に案件のフォルダーで setup を --profile・--host 付きで実行します（docs/harness/operations/SETUP_WALKTHROUGH.md）。`);
    const key = flag.startsWith('--') ? flag.slice(2) : '';
    if (!['target', 'name'].includes(key)) throw new Stop(`知らない引数です: ${flag}。node tools/new-project.mjs --help で書き方を確かめてください。`);
    if (Object.hasOwn(options, key)) throw new Stop(`${flag} が 2 回あります。1 回だけ渡してください。`);
    if (!value || value.startsWith('--')) throw new Stop(`${flag} に値がありません。`);
    options[key] = value;
  }
  if (!options.target) throw new Stop('--target <案件を作るフォルダー> を渡してください。node tools/new-project.mjs --help で書き方を確かめてください。');
  return options;
}

// 無い（親の途中がファイルで ENOTDIR になる時も含む）なら null。
async function lstatOrNull(path) {
  try { return await lstat(path); } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
}
async function exists(path) { return (await lstatOrNull(path)) !== null; }

function overlaps(a, b) {
  a = a.toLowerCase(); b = b.toLowerCase();
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}
const overlapMessage = (root, target) => `ハーネスのフォルダー ${root} と案件のフォルダー ${target} が重なっています（同じ・内側・外側）。ハーネスの外の、まだ無いフォルダーを --target に渡してください。`;
// 配布物の形から起動した時、<版> が .harness の下（ハーネスの .harness/releases/<版>、案件の .harness/updates/sources/source-*）
// にあれば、その .harness の親（外側のハーネスか案件の根）を返す。近い順。
function outerRootsOf(path) {
  const roots = [];
  for (; dirname(path) !== path; path = dirname(path)) if (basename(path).toLowerCase() === '.harness') roots.push(dirname(path));
  return roots;
}
function inside(root, path) {
  const rel = relative(root.toLowerCase(), path.toLowerCase());
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

// target を作ろうとした mkdir が EEXIST になった（自分が作る前に別のものが作った）か、
// createProject が「Target already exists」で拒んだか。どちらも自分は書いていない。
function lostRace(error, target) {
  const message = String(error?.message ?? error);
  return /^Target already exists/.test(message) || (error?.code === 'EEXIST' && typeof error.path === 'string' && resolve(error.path).toLowerCase() === target.toLowerCase());
}

// createProject・readCreationSource の英語の拒否を、利用者に分かる日本語に包む。知らない文は原文を添える。
function explainCreation(error, target) {
  const message = String(error?.message ?? error);
  const original = `理由（英語の原文）: ${message}`;
  const refetch = 'ハーネスを取得し直してから実行してください（git clone か、配布版の展開をやり直す）。';
  // 日本語の文（createProject の「生成は未完了です…」など）はそのまま出す。
  if (/[぀-ヿ一-鿿]/.test(message)) return message;
  if (/overlap/i.test(message)) return overlapMessage(source, target);
  if (/already exists/i.test(message) || lostRace(error, target)) return `案件のフォルダー ${target} は既にあります（空でも使いません）。まだ無いフォルダーを --target に渡してください。`;
  if (/^Target parent must exist/.test(message)) return `案件のフォルダーの親 ${dirname(target)} がフォルダーではありません。別の場所を --target に渡してください。`;
  if (error?.code === 'ENOENT' && typeof error.path === 'string') {
    const missing = resolve(error.path);
    if (missing.toLowerCase() === dirname(target).toLowerCase()) return `案件のフォルダーの親 ${dirname(target)} がありません（作った後に消えました）。同じコマンドをもう一度実行してください。`;
    if (inside(source, missing)) return `ハーネスのフォルダーに、配布版の記録にあるファイル ${missing} がありません。${refetch}`;
  }
  // 案件の側のリンク（scaffold-output.mjs の assertUnlinkedPath）と、取得先の側のリンク（distribution.mjs）を分ける。
  if (/^Symlink or junction is not allowed in the output path/.test(message)) return `案件のフォルダー ${target} がリンク（symlink・junction）を通る場所にあります。リンクを通らない場所を --target に渡してください。`;
  if (/^Symlink or junction is not allowed: |^Symlink is not allowed in a release/.test(message)) return `ハーネスのフォルダー ${source} がリンク（symlink・junction）を通る場所にあるか、中にリンクがあります。リンクを通らない実際の場所に置いたハーネスから実行してください。${original}`;
  if (/^An existing product is not a creation source/.test(message)) return `このフォルダー ${source} は案件です。ハーネスを取得したフォルダーの tools/new-project.mjs を使ってください。`;
  if (/^Creation source needs exactly one/.test(message)) return `ハーネスのフォルダー ${source} に配布版の記録（harness/base-release.json か manifest.json）が無いか、両方あります。${refetch}${original}`;
  if (/^Creation input changed/.test(message)) return `ハーネスのフォルダーの中身が、読んでいる間に変わりました。ハーネスを書き換えている処理（git pull など）が終わってから、同じコマンドをもう一度実行してください。${original}`;
  if (/bootstrap/i.test(message)) return `このハーネスの版は案件の作成に対応していません。新しい版を取得してください。${original}`;
  if (/^(Release |Invalid |Duplicate |Source membership|Hard-linked|Creation )|path escapes its root|hash mismatch|size mismatch|stamp|manifest/i.test(message)) return `ハーネスのフォルダーの中身が配布版の記録（harness/base-release.json）と合いません。${refetch}${original}`;
  return `案件のファイルを作れませんでした。${original}`;
}

function reasonOf(result, label) {
  if (result.error?.code === 'ETIMEDOUT') return `${label} が時間内に終わりませんでした（時間切れ）`;
  if (result.error?.code === 'ENOENT') return `${label} を起動できませんでした（コマンドが見つかりません）`;
  if (result.error) return `${label} を起動できませんでした（${result.error.code ?? result.error.message}）`;
  return `${label} が失敗しました（終了コード ${result.status ?? 'なし'}${result.signal ? `、signal ${result.signal}` : ''}）`;
}

function stopReport({ done, stage, reason, next, made = [] }) {
  const lines = ['', '案件の作成を途中で止めました。'];
  lines.push(`済んだ段: ${done.length ? done.map((index) => `[${index + 1}/3] ${STAGES[index]}`).join('、') : 'なし'}`);
  for (const line of made) lines.push(`済んだこと: ${line}`);
  lines.push(`止まった段: ${stage === null ? '始める前の確認' : `[${stage + 1}/3] ${STAGES[stage]}`}`);
  lines.push(`理由: ${reason}`);
  lines.push('次にすること:');
  for (const line of next) lines.push(`  ${line}`);
  console.error(lines.join('\n'));
  process.exitCode = 2;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) { console.log(HELP); return; }
  if (!(await isHarnessSource(source))) throw new Stop(`このフォルダー ${source} は案件です。ハーネスを取得したフォルダーの tools/new-project.mjs を使ってください。`);
  const outerRoots = source === scriptRoot ? [] : outerRootsOf(source);
  for (const outer of outerRoots) {
    if (!(await isHarnessSource(outer))) throw new Stop(`このフォルダー ${source} は案件 ${outer} の中の写しです。案件の中の写しからは作れません。ハーネスを取得したフォルダーの tools/new-project.mjs を使ってください。`);
  }
  const target = resolve(options.target);
  const name = options.name ?? basename(target);
  if (!isProjectName(name)) {
    throw new Stop(options.name === undefined
      ? `フォルダー名 ${name} は案件名に使えません。--name で英小文字・数字・ハイフンの名前を渡してください（英小文字で始め、英小文字か数字で終わる 1〜63 文字）。`
      : `案件名 ${name} は使えません。英小文字・数字・ハイフンの名前を渡してください（英小文字で始め、英小文字か数字で終わる 1〜63 文字）。`);
  }
  // 配布物の形から起動した時は、<版> を置いた外側のハーネスとも重ならないことを確かめる（その中へ書かない）。
  // 外側のハーネスを先に比べ、利用者が取得したフォルダーの名前で知らせる。
  for (const root of [...outerRoots, source]) if (overlaps(root, target)) throw new Stop(overlapMessage(root, target));
  if (await exists(target)) throw new Stop(explainCreation(new Error('already exists'), target));
  // 親のフォルダー: すでにある一番近い祖先を探す。リンクを通る場所・祖先がファイルの時は、何も作らずに止まる。
  const parent = dirname(target);
  let ancestor = parent, ancestorInfo;
  while (!(ancestorInfo = await lstatOrNull(ancestor)) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
  if (!ancestorInfo) throw new Stop(`案件のフォルダー ${target} の根（ドライブ）がありません。ある場所を --target に渡してください。`);
  try { await assertUnlinkedPath(ancestor); } catch (error) { throw new Stop(explainCreation(error, target)); }
  if (!ancestorInfo.isDirectory()) throw new Stop(`${ancestor} はフォルダーではなくファイルなので、案件のフォルダー ${target} の親に使えません。別の場所を --target に渡してください。`);
  // 取得先が配布版か（記録と中身が合うか）を、親のフォルダーを作る前に確かめる。createProject も同じ検査をもう一度行う。
  try { await readCreationSource(source); } catch (error) { throw new Stop(explainCreation(error, target)); }

  const done = [];
  console.log(`[1/3] ${STAGES[0]}`);
  // 作った親のフォルダーの一番上（作っていなければ null）。
  let createdParent = null;
  if (ancestor !== parent) {
    try {
      await assertUnlinkedPath(ancestor);
      // Windows では最初に作ったフォルダーが \\?\ 付きで返るので、外して表示の形に揃える。
      const first = await mkdir(parent, { recursive: true });
      createdParent = first ? resolve(first.replace(/^\\\\\?\\/, '')) : null;
    } catch (error) {
      stopReport({ done, stage: 0, reason: `親のフォルダー ${parent} を作れませんでした（${error?.code ?? error?.message ?? error}）。`, next: ['案件のフォルダーは作っていません。理由を直してから、同じコマンドをもう一度実行してください。'] });
      return;
    }
    if (createdParent) console.log(`  親のフォルダー ${parent} を作りました${createdParent === parent ? '' : `（${createdParent} から下を新しく作りました）`}。`);
  }
  let created;
  try {
    created = await createProject({ source, target, name });
  } catch (error) {
    const race = lostRace(error, target);
    const wrote = race ? false : await exists(target).catch(() => true);
    const inner = wrote ? `中に途中の ${target} があります` : race ? `中の ${target} は別のものが作りました` : '中は空';
    const made = createdParent
      ? [`親のフォルダー ${parent} は作りました（${inner}${createdParent === parent ? '' : `。新しく作ったのは ${createdParent} から下`}）。`]
      : [];
    stopReport({
      done, stage: 0, reason: explainCreation(error, target), made,
      next: wrote
        ? [`途中のファイルが ${target} に残っています。中身を確かめて消してから、別の未作成のフォルダーでやり直してください。`]
        : [createdParent
          ? '案件のファイルは書いていません。理由を直してから、同じコマンドをもう一度実行してください（作った親のフォルダーはそのまま使えます。要らなければ消してください）。'
          : '何も書いていません。理由を直してから、同じコマンドをもう一度実行してください。'],
    });
    return;
  }
  done.push(0);

  console.log(`[2/3] ${STAGES[1]}`);
  const setup = commandResult(process.execPath, [resolve(target, 'tools/harness.mjs'), 'setup', '--project-name', name, '--skip-agent-skills'], { cwd: target, stdio: 'inherit', timeout: SETUP_TIMEOUT_MS });
  if (!setup.ok) {
    stopReport({
      done, stage: 1, reason: `${reasonOf(setup, 'setup')}。案件のファイルは作成済みです（${target}）。`,
      next: [
        `cd ${quote(target)}`,
        `node tools/harness.mjs setup --project-name ${name} --skip-agent-skills`,
        'npm ci --ignore-scripts',
        '（同じ new-project.mjs をやり直すと、フォルダーが既にあるので始める前の確認で止まります。上のコマンドで続きを行ってください）',
      ],
    });
    return;
  }
  done.push(1);

  console.log(`[3/3] ${STAGES[2]}`);
  const npmArgs = ['ci', '--ignore-scripts', '--no-audit', '--no-fund'];
  const override = process.env[NPM_OVERRIDE];
  const npm = override
    ? commandResult(process.execPath, [resolve(override), ...npmArgs], { cwd: target, stdio: 'inherit', timeout: NPM_TIMEOUT_MS })
    : commandResult('npm', npmArgs, { cwd: target, stdio: 'inherit', timeout: NPM_TIMEOUT_MS });
  if (!npm.ok) {
    stopReport({
      done, stage: 2, reason: `${reasonOf(npm, 'npm ci')}。作成と setup は済みです（${target}）。`,
      next: [`cd ${quote(target)}`, 'npm ci --ignore-scripts'],
    });
    return;
  }

  console.log([
    '',
    `案件を作りました: ${target}（案件名 ${name}、ハーネス ${created.version}）`,
    '',
    '上の setup が表示した 1〜4 の案内は setup だけを打った時のものです。new-project の後は、次の手順を使ってください。',
    '次にすること:',
    `  1. そのフォルダーを Claude Code か GitHub Copilot で開きます（例: cd ${quote(target)} の後に claude、または VS Code などでフォルダーを開く）。`,
    '  2. 作りたいものを日本語で依頼します。',
    `  3. Databricks に接続する時は、そのフォルダーで node tools/harness.mjs setup --project-name ${name} --profile <プロファイル名> --host <ワークスペースのURL> を実行します（詳しくは docs/harness/operations/SETUP_WALKTHROUGH.md）。`,
    '  4. ハーネスの更新は docs/harness/operations/SAFE_LOCAL_UPDATE.md を見ます。',
  ].join('\n'));
}

try {
  await main();
} catch (error) {
  if (error instanceof Stop) stopReport({ done: [], stage: null, reason: error.message, next: ['何も書いていません。理由を直してから、もう一度実行してください。'] });
  else stopReport({ done: [], stage: null, reason: `予期しない失敗: ${error?.message ?? error}`, next: ['何も書いていません。node tools/new-project.mjs --help で書き方を確かめてください。'] });
}
