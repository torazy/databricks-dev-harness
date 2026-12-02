// 基盤の決め事（platform.config.json）による環境判定。本番か開発かを配備先の名前ではなく、環境の役割・見分け方（ワークスペース・カタログ・
// 誰の権限で動くか）・配備前の確認の記録で判断する。
// hook（command-policy）は純粋な判定だけを使い、ファイルの読み書きはこの部品の enforceDeployment / platformCheck が行う。
import { existsSync, realpathSync, statSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, join, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNoSecrets, cleanInline, commandResult, compactTimestamp, exists, optionList, pathInside, readJson, redact, sha256, timestamp, writeJson } from './shared.mjs';
import { validateSchema } from './schema.mjs';
import { profileEnvironment } from './databricks.mjs';

export const PLATFORM_FILE = 'platform.config.json';
export const CHECK_DIRECTORY = '.harness/runtime/platform';
export const DEPLOYMENT_RECORDS = 'work/evidence/deployments';
export const DECISION_RECORDS = 'work/evidence/platform';
export const CHECK_MAX_AGE_MS = 60 * 60 * 1000;
// 決め事が無い案件の扱いの表示用の値（platformSummary の legacyWithoutRules に出すだけ）。判定には使わない。
// 決め事が無い案件の判定は command-policy の databricksViolation が platform.status === 'absent' で分け、配備先が dev の 1 つだけ・
// プロファイルの明示（--profile・-p・前置きの DATABRICKS_CONFIG_PROFILE=値）・本番らしい値なしの時だけ通す。値を false にしても配備は止まらない。
// 決め事を作るまで止める運用にしたい時は、値を変えるのではなく案件で決め事（platform.config.json）を作る。
export const LEGACY_WITHOUT_RULES = true;
const ROLES = ['development', 'test', 'production'];
// 本番のカタログに持っていてはいけない権限（書込み系）。
const WRITE_PRIVILEGES = ['MODIFY', 'CREATE TABLE', 'CREATE SCHEMA', 'WRITE VOLUME', 'ALL PRIVILEGES', 'ALL_PRIVILEGES', 'MANAGE', 'OWNER', 'CREATE_TABLE', 'CREATE_SCHEMA', 'WRITE_VOLUME'];
const schemaDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'harness', 'schemas');

const NO_BYPASS = '止められた操作を、別のコマンド・API・スクリプトで行ったり、利用者に代わりに実行してもらったりして回避しないでください。';
export const PLATFORM_REASON = {
  invalid: `基盤の決め事（${PLATFORM_FILE}）が読めないか形が違うため、配備・実行を止めました。決め事がある案件では、読めない時は本番として扱います。node tools/harness.mjs platform show で内容を確かめ、platform update で直してください。` + NO_BYPASS,
  profile: '基盤の決め事がある案件では、配備・実行のコマンドにプロファイルを明示してください（--profile 名前）。端末に残った環境変数は明示と数えません。' + NO_BYPASS,
  target: (target) => `配備先「${target}」は基盤の決め事（${PLATFORM_FILE} の targets）に無いため、本番として扱い止めました。決め事に対応を足すか、決め事にある配備先を使ってください。` + NO_BYPASS,
  role: (environment, action, route) => `配備先に対応する環境「${environment.id}」（役割: ${roleLabel(environment.role)}）では、AIによる${action === 'run' ? '実行' : '配備'}は許されていません。${environment.rules.deployBy === 'human' ? `本番への反映は人が行います${route ? `（経路: ${route}）` : ''}。` : '決め事の設定で許可されていません。'}` + NO_BYPASS,
  check: (target, profile, bundle = null) => `基盤の決め事がある案件では、配備・実行の前に配備前の確認が要ります。${bundle ? `この配備は入れ子の Bundle（${bundle}/databricks.yml）で行われるため、その Bundle の確認で照合します。` : ''}先に node tools/harness.mjs platform check --target ${target} --profile ${profile}${bundle ? ` --bundle ${quoteArgument(bundle)}` : ''} を実行してください（同じ配備先・プロファイル・変数・設定で、60分以内の確認だけが有効です）。` + NO_BYPASS,
  stale: '配備前の確認が古い（60分超）か、設定・変数・決め事が確認の後に変わっています。node tools/harness.mjs platform check をやり直してください。' + NO_BYPASS,
  staleBundle: (target, profile, bundle) => `入れ子の Bundle（${bundle}/databricks.yml）の配備前の確認が古い（60分超）か、設定・変数・決め事が確認の後に変わっています。node tools/harness.mjs platform check --target ${target} --profile ${profile} --bundle ${quoteArgument(bundle)} をやり直してください。` + NO_BYPASS,
  bundleUnknown: '基盤の決め事がある案件で、配備・実行をどの Bundle（databricks.yml のあるフォルダー）で行うかを決められないため止めました（行き先の分からない cd・popd・候補が複数になる移動の後、作業フォルダーを変える前置きの旗（env -C・sudo -D など）、DATABRICKS_BUNDLE_ROOT・BUNDLE_ROOT の差し替え、別名の Bundle のファイル（databricks.yaml・bundle.yml など）、案件の外での配備）。前置きの旗や差し替えを使わず、cd の行き先を文字どおり1つに書くか案件の根から配備し、入れ子の Bundle は node tools/harness.mjs platform check --target 配備先 --profile プロファイル --bundle 場所 で確かめてから配備してください。' + NO_BYPASS,
  wrapped: '基盤の決め事がある案件では、配備・実行のコマンドを別のコマンドで包まず（npx dotenv -- や pwsh -Command、package.json のスクリプト（npm run など）など）、databricks を直接1行で書いてください。' + NO_BYPASS,
  record: '配備の記録（work/evidence/deployments/）を書けなかったため止めました。フォルダーの権限を確かめてください。',
};
const roleLabel = (role) => ({ development: '開発', test: '試験', production: '本番' })[role] ?? role;

// ---- 読み込みと検査 ----
export function normalizeHost(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) return null;
    return `https://${url.host.toLowerCase()}`;
  } catch { return null; }
}
async function schema(name) { return readJson(join(schemaDirectory, `${name}.schema.json`)); }

export async function validatePlatformRules(rules) {
  const errors = validateSchema(await schema('platform'), rules);
  if (errors.length) return errors;
  const ids = new Set();
  for (const environment of rules.environments) {
    const where = `environments[${environment.id}]`;
    if (ids.has(environment.id)) errors.push(`${where}: 同じIDの環境が2つあります`);
    ids.add(environment.id);
    if (!ROLES.includes(environment.role)) errors.push(`${where}: 役割が不正です`);
    const { match, rules: environmentRules } = environment;
    // 床: 本番の役割ではAIの配備・実行を許可にできない。
    if (environment.role === 'production') {
      if (environmentRules.agentMayDeploy || environmentRules.agentMayRun) errors.push(`${where}: 本番の役割では agentMayDeploy / agentMayRun を true にできません`);
      if (environmentRules.agentMayStartCluster) errors.push(`${where}: 本番の役割では agentMayStartCluster を true にできません`);
      if (environmentRules.deployBy !== 'human') errors.push(`${where}: 本番の役割では deployBy は human です`);
      if (!cleanInline(environmentRules.route)) errors.push(`${where}: 本番の役割では route（人が配備する経路）が要ります`);
    }
    if (environmentRules.deployBy === 'agent' && !environmentRules.agentMayDeploy) errors.push(`${where}: deployBy が agent なら agentMayDeploy は true です`);
    if (!match.workspaceHost && !match.workspaceId) errors.push(`${where}: 見分け方にワークスペースのURL（workspaceHost）かID（workspaceId）が要ります`);
    if (match.workspaceHost && !normalizeHost(match.workspaceHost)) errors.push(`${where}: workspaceHost はHTTPSのワークスペースのURL（pathなし）で書いてください`);
  }
  // 同じワークスペースを共有する環境はカタログで分ける。同じ見分け方の環境は2つ持てない。
  const key = (match) => JSON.stringify({ host: match.workspaceHost ? normalizeHost(match.workspaceHost) : null, id: match.workspaceId ?? null, catalog: match.catalog ?? null, runAs: match.runAs ?? null });
  const seen = new Map();
  for (const environment of rules.environments) {
    const signature = key(environment.match);
    if (seen.has(signature)) errors.push(`environments[${environment.id}]: 見分け方が「${seen.get(signature)}」と同じです`);
    seen.set(signature, environment.id);
    const sharing = rules.environments.filter((other) => other !== environment && sameWorkspace(other.match, environment.match));
    if (sharing.length && !environment.match.catalog) errors.push(`environments[${environment.id}]: 同じワークスペースを「${sharing.map((item) => item.id).join('、')}」と共有するため、見分け方に catalog が要ります`);
  }
  for (const [target, id] of Object.entries(rules.targets)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(target)) errors.push(`targets: 配備先の名前「${target}」が不正です`);
    if (!ids.has(id)) errors.push(`targets[${target}]: 環境「${id}」がありません`);
  }
  return errors;
}
function sameWorkspace(a, b) {
  if (a.workspaceId && b.workspaceId) return a.workspaceId === b.workspaceId;
  if (a.workspaceHost && b.workspaceHost) return normalizeHost(a.workspaceHost) === normalizeHost(b.workspaceHost);
  return false;
}

// 決め事の読み込み。absent（無い）/ invalid（読めない・形が違う。本番扱い）/ ok。
export async function loadPlatformRules(root) {
  const path = join(root, PLATFORM_FILE);
  if (!(await exists(path))) return { status: 'absent', rules: null, errors: [] };
  let raw;
  try { raw = await readFile(path, 'utf8'); } catch (error) { return { status: 'invalid', rules: null, errors: [error.message] }; }
  let rules;
  try { rules = JSON.parse(raw); } catch { return { status: 'invalid', rules: null, errors: ['JSONとして読めません'] }; }
  const errors = await validatePlatformRules(rules).catch((error) => [error.message]);
  return errors.length ? { status: 'invalid', rules: null, errors } : { status: 'ok', rules, sha256: sha256(raw) };
}

// ---- 判定（純粋。hookの command-policy から使う）----
export function environmentForTarget(rules, target) {
  const id = rules.targets[target];
  return id ? rules.environments.find((environment) => environment.id === id) ?? null : null;
}
// action: 'deploy' | 'run'
export function targetDecision(rules, target, action) {
  if (!target) return { allow: false, reason: PLATFORM_REASON.target(String(target)) };
  const environment = environmentForTarget(rules, target);
  if (!environment) return { allow: false, environment: null, reason: PLATFORM_REASON.target(target) };
  const allowed = action === 'run' ? environment.rules.agentMayRun : environment.rules.agentMayDeploy;
  if (!allowed) return { allow: false, environment, reason: PLATFORM_REASON.role(environment, action, environment.rules.route) };
  return { allow: true, environment, reason: null };
}

const catalogPattern = (pattern) => new RegExp('^' + String(pattern).replace(/[.+^$(){}|\\?]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
// observed: { workspaceHost, workspaceId, catalogs: [], runAs: { kind: 'user' | 'service-principal' | 'other-user', name } }
export function matchEnvironment(rules, observed) {
  const matches = rules.environments.filter((environment) => {
    const { match } = environment;
    if (match.workspaceHost && (!observed.workspaceHost || normalizeHost(observed.workspaceHost) !== normalizeHost(match.workspaceHost))) return false;
    if (match.workspaceId && (!observed.workspaceId || String(observed.workspaceId) !== String(match.workspaceId))) return false;
    if (match.catalog) {
      const catalogs = Array.isArray(observed.catalogs) ? observed.catalogs : [];
      if (!catalogs.length || !catalogs.every((name) => catalogPattern(match.catalog).test(name))) return false;
    }
    if (match.runAs) {
      const runAs = observed.runAs;
      if (!runAs) return false;
      if (match.runAs === 'user' ? runAs.kind !== 'user' : !(runAs.kind === 'service-principal' && runAs.name === match.runAs.slice('service-principal:'.length))) return false;
    }
    if (match.mode && observed.mode !== match.mode) return false;
    return true;
  });
  if (!matches.length) return { status: 'unmatched', environment: null };
  if (matches.length > 1) return { status: 'ambiguous', environment: null, ids: matches.map((item) => item.id) };
  return { status: 'matched', environment: matches[0] };
}

// ---- 指紋と確認の記録 ----
async function expandPattern(root, pattern) {
  const segments = pattern.split('/').filter((part) => part && part !== '.');
  const found = [];
  async function walk(directory, index) {
    if (index === segments.length) { try { if ((await stat(directory)).isFile()) found.push(directory); } catch { /* 無い */ } return; }
    const segment = segments[index];
    if (segment === '**') {
      await walk(directory, index + 1);
      let entries = []; try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) if (entry.isDirectory()) await walk(join(directory, entry.name), index);
      return;
    }
    if (!/[*?]/.test(segment)) { await walk(join(directory, segment), index + 1); return; }
    const matcher = new RegExp('^' + segment.replace(/[.+^$(){}|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '.') + '$');
    let entries = []; try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) if (matcher.test(entry.name)) await walk(join(directory, entry.name), index + 1);
  }
  await walk(root, 0);
  return found;
}
// ---- Bundle の場所----
// 場所は案件の根からの相対パス（/ 区切り）。根は null（記録・指紋に bundle を入れない。今までの指紋・記録と同じ）。
const BUNDLE_FILE = 'databricks.yml';
const BUNDLE_ALIASES = ['databricks.yaml', 'bundle.yml', 'bundle.yaml'];
function quoteArgument(value) { return /[\s"'`$&|;<>()]/.test(value) ? `"${value}"` : value; }
const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };
const realPath = (path) => { try { return realpathSync.native(path); } catch { return null; } };
const outside = (rel) => rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
const toBundle = (rel) => (rel === '' ? null : rel.split(sep).join('/'));
// 配備を起こす場所の候補（command-policy の locator の候補の配列）から、Bundle の場所を決める読み手を作る。hook が deploymentIntents に渡す。
// 場所から案件の根まで上へたどり、最初に databricks.yml を持つフォルダー（Databricks CLI と同じたどり方の想定）。根の外へは出ない。
// 返り値: 根なら {}、入れ子なら { bundle }、決められない（候補が1つでない・場所が分からない・案件の外・たどる途中に別名の Bundle のファイル）なら { unresolvedBundle: true }。
export function bundleLocator(root) {
  const projectRoot = realPath(root) ?? resolve(root);
  const cache = new Map();
  const locate = (place) => {
    if (typeof place !== 'string') return undefined;
    // 存在しない場所は、存在する一番近い祖先の実際の場所に残りを足して読む（記号リンクや大文字・小文字の違いで根の外と見誤らない）。
    let current = resolve(place); const rest = [];
    while (!existsSync(current)) { const parent = dirname(current); if (parent === current) return undefined; rest.unshift(basename(current)); current = parent; }
    let directory = join(realPath(current) ?? current, ...rest);
    if (outside(relative(projectRoot, directory))) return undefined;
    for (;;) {
      const rel = relative(projectRoot, directory);
      // 別名の Bundle のファイル（databricks.yaml・bundle.yml・bundle.yaml）がたどる途中にあれば、CLI がどれを使うか分からないので決めない。
      if (BUNDLE_ALIASES.some((name) => isFile(join(directory, name)))) return undefined;
      if (rel === '' || isFile(join(directory, BUNDLE_FILE))) return toBundle(rel);
      directory = dirname(directory);
    }
  };
  return (places) => {
    const list = Array.isArray(places) ? places : [places];
    if (list.length !== 1) return { unresolvedBundle: true };
    const key = String(list[0]);
    if (!cache.has(key)) cache.set(key, locate(list[0]));
    const bundle = cache.get(key);
    if (bundle === undefined) return { unresolvedBundle: true };
    return bundle === null ? {} : { bundle };
  };
}
// platform check --bundle の値を確かめる。案件の中の既存のフォルダーで databricks.yml を持つものだけ。根（省略・.）は null。
export function resolveBundleOption(root, value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !cleanInline(value)) throw new Error('--bundle には案件の中の Bundle のフォルダー（databricks.yml のある場所）を相対パスで指定してください。');
  const text = cleanInline(value);
  if (isAbsolute(text) || /^[A-Za-z]:/.test(text) || /^[\\/]/.test(text)) throw new Error(`--bundle は案件の根からの相対パスで指定してください（絶対パスは受け付けません）: ${text}`);
  const projectRoot = realPath(root) ?? resolve(root);
  const lexical = resolve(root, text);
  if (outside(relative(resolve(root), lexical))) throw new Error(`--bundle の場所が案件の外です: ${text}`);
  if (!existsSync(lexical)) throw new Error(`--bundle の場所がありません: ${text}`);
  let info; try { info = statSync(lexical); } catch { throw new Error(`--bundle の場所を読めません: ${text}`); }
  if (!info.isDirectory()) throw new Error(`--bundle にはフォルダーを指定してください（ファイルは受け付けません）: ${text}`);
  const actual = realPath(lexical) ?? lexical;
  const rel = relative(projectRoot, actual);
  if (outside(rel)) throw new Error(`--bundle の場所が案件の外です: ${text}`);
  if (!isFile(join(actual, BUNDLE_FILE))) throw new Error(`--bundle の場所に ${BUNDLE_FILE} がありません: ${text}`);
  return toBundle(rel);
}

// Bundleの設定ファイル: databricks.yml と、その include: で指定したファイル。bundle（根からの相対パス）を渡すとその Bundle の分。
// 返すパスはどちらも案件の根からの相対パス。
export async function bundleFiles(root, bundle = null) {
  const base = bundle ? join(root, bundle) : root;
  const main = join(base, 'databricks.yml');
  if (!(await exists(main))) return [];
  const text = await readFile(main, 'utf8');
  const patterns = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^include:\s*$/.test(lines[index])) continue;
    for (let next = index + 1; next < lines.length; next += 1) {
      const match = lines[next].match(/^\s+-\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/);
      if (!match) { if (/^\S/.test(lines[next])) break; continue; }
      patterns.push(match[1].trim());
    }
  }
  const files = new Set([main]);
  for (const pattern of patterns) { pathInside(base, pattern.replace(/[*?]/g, 'x'), 'bundle include'); for (const file of await expandPattern(base, pattern)) files.add(file); }
  return [...files].map((file) => file.slice(root.length + 1).replaceAll('\\', '/')).sort();
}
// 配備先・プロファイル・変数・Bundleの設定（入れ子なら場所も）・決め事の内容から作る指紋。どれかが変わると確認は無効になる。
// 根の Bundle（bundle なし）の指紋は入れ子の Bundle を扱う前と同じ（既存の確認の記録を無効にしない）。
export async function deploymentFingerprint(root, { target, profile, vars = [], bundle = null }) {
  const files = {};
  for (const path of await bundleFiles(root, bundle)) files[path] = sha256(await readFile(join(root, path)));
  const rulesBytes = await readFile(join(root, PLATFORM_FILE));
  return sha256(JSON.stringify({ schemaVersion: 1, target, profile, vars: [...vars].map(String).sort(), files, rules: sha256(rulesBytes), ...(bundle ? { bundle } : {}) }));
}
export async function verifyCheckRecord(root, fingerprint, now = Date.now()) {
  const path = join(root, CHECK_DIRECTORY, `${fingerprint}.json`);
  if (!(await exists(path))) return { ok: false, reason: 'missing', record: null };
  let record;
  try { record = JSON.parse(await readFile(path, 'utf8')); } catch { return { ok: false, reason: 'unreadable', record: null }; }
  if (validateSchema(await schema('platform-check'), record).length || record.fingerprint !== fingerprint) return { ok: false, reason: 'invalid', record: null };
  const checkedAt = Date.parse(record.checkedAt);
  if (!Number.isFinite(checkedAt) || checkedAt > now || now - checkedAt > CHECK_MAX_AGE_MS) return { ok: false, reason: 'stale', record: null };
  return { ok: true, reason: null, record };
}

// hookの許可の後に呼ぶ。決め事がある案件では、直接書かれた配備・実行のコマンドごとに確認の記録を照合し、通す時は配備の記録を書く。
// contexts: command-policy の deploymentIntents(...).direct。wrapped: 包んだ形や配備先が1つでない配備・実行があるか（あれば止める）。
const sameVars = (a, b) => JSON.stringify([...(a ?? [])].map(String).sort()) === JSON.stringify([...(b ?? [])].map(String).sort());
// 照合（verifyDeployment）と記録（recordDeployments）を分ける。hook は照合を細かい判定の中で行い、記録は全部の判定
// （大きさの検査・細かい判定・関門・管理ファイルの判定・loop の保護対象の編集）の後で、最終が通す時だけ書く。
// enforceDeployment は照合と記録を続けて行う（互換。試験と他の呼び出し元が、通す時に記録まで書かれることを前提にしている）。
export async function enforceDeployment(root, { platform, contexts, wrapped = false, text }, { now = Date.now() } = {}) {
  const checked = await verifyDeployment(root, { platform, contexts, wrapped }, { now });
  if (checked.deny) return { deny: checked.deny, records: [] };
  return recordDeployments(root, checked.verified, text);
}
// 照合だけ。止める時は { deny: 理由, verified: [] }、通す時は { deny: null, verified: [記録に書く照合の結果] }（何も書かない）。
export async function verifyDeployment(root, { platform, contexts, wrapped = false }, { now = Date.now() } = {}) {
  if (platform?.status !== 'ok') return { deny: null, verified: [] };
  if (wrapped) return { deny: PLATFORM_REASON.wrapped, verified: [] };
  if (!contexts.length) return { deny: null, verified: [] };
  const verified = [];
  for (const context of contexts) {
    // 配備を起こす場所から Bundle を決められない配備は止める（fail-closed）。入れ子の Bundle はその場所の確認と指紋で照合する。
    if (context.unresolvedBundle) return { deny: PLATFORM_REASON.bundleUnknown, verified: [] };
    const bundle = context.bundle || null;
    const stale = bundle ? PLATFORM_REASON.staleBundle(context.target, context.profile, bundle) : PLATFORM_REASON.stale;
    const fingerprint = await deploymentFingerprint(root, { ...context, bundle });
    const result = await verifyCheckRecord(root, fingerprint, now);
    if (!result.ok) return { deny: result.reason === 'missing' ? PLATFORM_REASON.check(context.target, context.profile, bundle) : stale, verified: [] };
    // 記録の中身も今のコマンドと決め事に合うこと（指紋だけに頼らない）。
    const expected = environmentForTarget(platform.rules, context.target), record = result.record;
    if (!expected || record.target !== context.target || record.profile !== context.profile || !sameVars(record.vars, context.vars) || record.environmentId !== expected.id || record.role !== expected.role || (record.bundle ?? null) !== bundle) return { deny: stale, verified: [] };
    verified.push({ context, fingerprint, check: record });
  }
  return { deny: null, verified };
}
// 記録だけ（照合の結果ごとに配備の記録を書く）。書けなければ { deny: PLATFORM_REASON.record }（書けた分は残る。今までと同じ）。
export async function recordDeployments(root, verified, text) {
  const records = [];
  for (const item of verified) {
    try { records.push(await recordAllowance(root, item, text)); } catch { return { deny: PLATFORM_REASON.record, records: [] }; }
  }
  return { deny: null, records };
}
export async function recordAllowance(root, { context, fingerprint, check }, text) {
  const path = pathInside(root, `${DEPLOYMENT_RECORDS}/${compactTimestamp()}-${context.target.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`, 'deployment record');
  const record = {
    schemaVersion: 1, kind: 'deployment-allowance', allowedAt: timestamp(), action: context.action, target: context.target, profile: context.profile, vars: context.vars.map((item) => redact(item)), ...(context.bundle ? { bundle: context.bundle } : {}),
    environmentId: check.environmentId, role: check.role, observed: check.observed, fingerprint, checkedAt: check.checkedAt,
    command: redact(String(text ?? '')).slice(0, 2000), result: 'allowed-by-hook; deployment outcome not observed',
  };
  await writeJson(path, record);
  return { path: path.slice(root.length + 1).replaceAll('\\', '/'), record };
}

// ---- 配備前の確認（platform check）----
function parseJson(result, label) {
  if (!result.ok) throw new Error(`${label} に失敗しました（exit ${result.status ?? '不明'}）。資格情報を含む出力は保存しません。`);
  try { return JSON.parse(result.stdout); } catch { throw new Error(`${label} の出力がJSONではありません。`); }
}
function collectCatalogs(value, out = new Set()) {
  if (Array.isArray(value)) { for (const item of value) collectCatalogs(item, out); return out; }
  if (!value || typeof value !== 'object') return out;
  for (const [key, child] of Object.entries(value)) {
    if (/^(?:catalog|catalog_name)$/.test(key) && typeof child === 'string' && child && !/\$\{/.test(child)) out.add(child);
    else collectCatalogs(child, out);
  }
  return out;
}
function observedFrom(resolved, auth, user, workspaceId) {
  const workspace = resolved?.workspace ?? {};
  const runAsRaw = resolved?.run_as ?? null;
  let runAs = { kind: 'user', name: user?.userName ?? null };
  if (runAsRaw?.service_principal_name) runAs = { kind: 'service-principal', name: String(runAsRaw.service_principal_name) };
  else if (runAsRaw?.user_name && user?.userName && String(runAsRaw.user_name).toLowerCase() !== String(user.userName).toLowerCase()) runAs = { kind: 'other-user', name: String(runAsRaw.user_name) };
  const catalogs = new Set(collectCatalogs(resolved?.resources ?? {}));
  for (const [name, variable] of Object.entries(resolved?.variables ?? {})) if (/catalog/i.test(name) && typeof variable?.value === 'string' && variable.value && !/\$\{/.test(variable.value)) catalogs.add(variable.value);
  return {
    workspaceHost: typeof workspace.host === 'string' ? normalizeHost(workspace.host) : (auth?.details?.host ? normalizeHost(auth.details.host) : null),
    workspaceId: workspaceId ?? null,
    rootPath: typeof workspace.root_path === 'string' ? workspace.root_path : null,
    mode: typeof resolved?.bundle?.mode === 'string' ? resolved.bundle.mode : (typeof resolved?.mode === 'string' ? resolved.mode : null),
    catalogs: [...catalogs].sort(),
    runAs,
    userName: user?.userName ?? null,
  };
}
function classifyGrantsFailure(result) {
  const text = `${result.stderr}\n${result.stdout}`;
  if (/PERMISSION_DENIED|does not exist|NOT_FOUND|not found|METASTORE|insufficient|Unauthorized/i.test(text)) return 'cannot-read-treated-as-no-write';
  return 'error';
}
const MAX_PATTERN_CATALOGS = 25;
// 所有者が今の利用者か。本人、本人が直接属するグループ、ワークスペース管理者のグループ（_workspace_admins_…）で本人が admins に属する時。
// 入れ子のグループやアカウントのグループの間接の所属は current-user me に出ないため判定できない（手引きの限界に書く）。
function ownedByUser(owner, user) {
  const name = String(owner ?? '').trim().toLowerCase();
  if (!name) return false;
  if (user.userName && name === String(user.userName).toLowerCase()) return true;
  if (user.groups.some((group) => group.toLowerCase() === name)) return true;
  return /^_workspace_admins_/.test(name) && user.groups.some((group) => group.toLowerCase() === 'admins');
}
// 1つの本番カタログについて、今の利用者が書込み系の権限か所有者かを確かめる（読み取りだけ）。所有者は権限の一覧に出ないため、カタログの情報で見る。
function catalogWriteCheck(run, profile, environment, catalog, user, failures) {
  const check = { environment: environment.id, catalog, status: 'no-write', privileges: [] };
  const grants = run(['grants', 'get-effective', 'catalog', catalog, '--principal', user.userName ?? '', '--profile', profile, '-o', 'json']);
  if (!grants.ok) {
    check.status = classifyGrantsFailure(grants);
    if (check.status === 'error') failures.push(`本番カタログ ${catalog} の権限を確かめられませんでした（通信・認証・不明なエラー）`);
    return check;
  }
  try { const payload = JSON.parse(grants.stdout); check.privileges = (payload.privilege_assignments ?? []).flatMap((item) => (item.privileges ?? []).map((entry) => String(entry.privilege ?? entry).toUpperCase())).filter((privilege) => WRITE_PRIVILEGES.includes(privilege)); }
  catch { failures.push(`本番カタログ ${catalog} の権限の出力を読めませんでした`); check.status = 'error'; return check; }
  const detail = run(['catalogs', 'get', catalog, '--profile', profile, '-o', 'json']);
  if (detail.ok) {
    try { const owner = String(JSON.parse(detail.stdout).owner ?? ''); if (ownedByUser(owner, user)) { check.privileges.push('OWNER'); check.owner = owner; } }
    catch { failures.push(`本番カタログ ${catalog} の情報の出力を読めませんでした`); check.status = 'error'; return check; }
  } else if (classifyGrantsFailure(detail) === 'error') { failures.push(`本番カタログ ${catalog} の所有者を確かめられませんでした（通信・認証・不明なエラー）`); check.status = 'error'; return check; }
  if (check.privileges.length) { check.status = 'writable'; failures.push(`今の利用者は本番カタログ ${catalog} に書込み系の権限（${check.privileges.join('、')}）を持っています。開発の権限で本番に書けない状態にしてください（権限の変更は人が行います）`); }
  return check;
}
// AIが配備の前に自分で実行する。読み取りだけ。実行ファイルの差し替えは受け付けない（PATHの databricks だけ）。
export async function platformCheck(root, options = {}, dependencies = {}) {
  if (options.databricks_command || process.env.HARNESS_DATABRICKS_COMMAND) throw new Error('platform check は databricks の実行ファイルの差し替えを受け付けません（PATH の databricks だけを使います）。');
  const target = cleanInline(options.target), profile = cleanInline(options.profile);
  if (!target || !profile) throw new Error('platform check には --target と --profile が要ります。');
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(profile)) throw new Error('プロファイル名が不正です。');
  const vars = optionList(options.var).map(String);
  for (const item of vars) if (!/^[A-Za-z_][\w.-]*=.*$/.test(item)) throw new Error(`--var は 名前=値 の形で書いてください: ${item}`);
  if (redact(vars.join('\n')) !== vars.join('\n')) throw new Error('--var に秘密らしい値（トークン・パスワード）が含まれています。秘密は変数ではなく Databricks の secret で渡してください。');
  // 入れ子の Bundle: databricks の呼び出しをその場所で行い、指紋と記録に場所を入れる。根（省略・.）は今までと同じ。
  const bundle = resolveBundleOption(root, options.bundle);
  const platform = await loadPlatformRules(root);
  if (platform.status !== 'ok') throw new Error(platform.status === 'absent' ? `基盤の決め事（${PLATFORM_FILE}）がありません。platform init で作ってください。` : `基盤の決め事が読めません: ${platform.errors.join('; ')}`);
  const expected = environmentForTarget(platform.rules, target);
  if (!expected) throw new Error(PLATFORM_REASON.target(target));
  const runner = dependencies.run ?? commandResult;
  const env = profileEnvironment();
  const cwd = bundle ? join(root, bundle) : root;
  const run = (args, timeout = 60_000) => runner('databricks', args, { cwd, timeout, env });
  const varArgs = vars.flatMap((item) => ['--var', item]);
  const resolved = parseJson(run(['bundle', 'validate', '-t', target, '--profile', profile, ...varArgs, '-o', 'json'], 180_000), 'databricks bundle validate');
  const profiles = parseJson(run(['auth', 'profiles', '--skip-validate', '-o', 'json']), 'databricks auth profiles');
  const selected = (Array.isArray(profiles.profiles) ? profiles.profiles : []).find((item) => item.name === profile);
  if (!selected?.host) throw new Error(`プロファイル ${profile} が無いか、接続先が未設定です。`);
  const auth = parseJson(run(['auth', 'describe', '--profile', profile, '-o', 'json']), 'databricks auth describe');
  if (auth.status !== 'success' || auth.error || auth.account_id || !auth.details?.host) throw new Error(`プロファイル ${profile} の認証を確認できませんでした。`);
  if (normalizeHost(auth.details.host) !== normalizeHost(selected.host)) throw new Error('認証したワークスペースがプロファイルの接続先と一致しません。');
  const me = parseJson(run(['current-user', 'me', '--profile', profile, '-o', 'json']), 'databricks current-user me');
  const user = { userName: me.userName ?? me.user_name ?? null, groups: (Array.isArray(me.groups) ? me.groups : []).map((group) => String(group?.display ?? '')).filter(Boolean) };
  let workspaceId = null;
  const assignment = run(['api', 'get', '/api/2.1/unity-catalog/current-metastore-assignment', '--profile', profile]);
  if (assignment.ok) { try { const value = JSON.parse(assignment.stdout)?.workspace_id; if (value !== undefined && value !== null) workspaceId = String(value); } catch { /* 取れない */ } }
  const observed = observedFrom(resolved, auth, user, workspaceId);
  const failures = [];
  if (!user.userName) failures.push('今の利用者の名前（current-user me の userName）が取れません');
  if (!observed.workspaceHost) failures.push('解決された配備先のワークスペースが取れません');
  if (!observed.rootPath) failures.push('解決された配備フォルダー（workspace.root_path）が取れません');
  if (normalizeHost(auth.details.host) !== observed.workspaceHost) failures.push('Bundleが解決したワークスペースと、認証したワークスペースが一致しません');
  if (expected.match.workspaceId && !observed.workspaceId) failures.push('決め事にワークスペースIDがありますが、問い合わせで取れませんでした');
  if (expected.match.mode && !observed.mode) failures.push('Bundleの mode が取れませんでした');
  const matched = matchEnvironment(platform.rules, observed);
  if (matched.status === 'unmatched') failures.push('解決された配備先が、決め事のどの環境にも当てはまりません（本番扱い）');
  else if (matched.status === 'ambiguous') failures.push(`解決された配備先が複数の環境（${matched.ids.join('、')}）に当てはまり曖昧です（本番扱い）`);
  else if (matched.environment.id !== expected.id) failures.push(`配備先「${target}」は環境「${expected.id}」のはずですが、実体は環境「${matched.environment.id}」です`);
  // 本番の環境に書けてはいけないことの確認。型（prod_*）は読み取りでカタログを列挙し、当たるものを1つずつ確かめる。
  const productionWriteChecks = [];
  let catalogNames = null;
  for (const environment of platform.rules.environments.filter((item) => item.role === 'production' && item.match.catalog)) {
    let names = [environment.match.catalog];
    if (/[*?]/.test(environment.match.catalog)) {
      if (catalogNames === null) {
        const listed = run(['catalogs', 'list', '--profile', profile, '-o', 'json'], 120_000);
        let parsed = null;
        if (listed.ok) { try { const payload = JSON.parse(listed.stdout); parsed = (Array.isArray(payload) ? payload : payload.catalogs ?? []).map((item) => String(item?.name ?? '')).filter(Boolean); } catch { parsed = null; } }
        if (!parsed) { failures.push(`本番カタログの型 ${environment.match.catalog} を確かめるためのカタログの一覧（catalogs list）が取れませんでした`); productionWriteChecks.push({ environment: environment.id, catalog: environment.match.catalog, status: 'error' }); continue; }
        catalogNames = parsed;
      }
      names = catalogNames.filter((name) => catalogPattern(environment.match.catalog).test(name));
      if (names.length > MAX_PATTERN_CATALOGS) { failures.push(`本番カタログの型 ${environment.match.catalog} に当たるカタログが多すぎます（${names.length}）。決め事を具体名にしてください`); productionWriteChecks.push({ environment: environment.id, catalog: environment.match.catalog, status: 'too-many' }); continue; }
      if (!names.length) { productionWriteChecks.push({ environment: environment.id, catalog: environment.match.catalog, status: 'no-matching-catalog' }); continue; }
    }
    for (const name of names) productionWriteChecks.push(catalogWriteCheck(run, profile, environment, name, user, failures));
  }
  const checkedAt = timestamp();
  const fingerprint = await deploymentFingerprint(root, { target, profile, vars, bundle });
  const summary = { schemaVersion: 1, fingerprint, target, profile, vars, ...(bundle ? { bundle } : {}), environmentId: expected.id, role: expected.role, observed, productionWriteChecks, checkedAt, executableOverride: false, result: failures.length ? 'fail' : 'pass', failures };
  const evidencePath = pathInside(root, `${DEPLOYMENT_RECORDS}/${compactTimestamp()}-${target.replace(/[^A-Za-z0-9_.-]/g, '_')}-check.json`, 'check evidence');
  await writeJson(evidencePath, summary);
  if (!failures.length) {
    const { failures: _omit, ...record } = summary;
    await writeJson(pathInside(root, `${CHECK_DIRECTORY}/${fingerprint}.json`, 'check record'), record);
  }
  const output = { ...summary, evidence: evidencePath.slice(root.length + 1).replaceAll('\\', '/') };
  console.log(JSON.stringify(output, null, 2));
  if (failures.length) process.exitCode = 1;
  return output;
}

// ---- 設定（init / update / import / show）----
function decisionBlock(options) {
  for (const key of ['actor', 'evidence']) if (!cleanInline(options[key])) throw new Error(`platform ${options.command} には --${key} が要ります（利用者の判断の記録）。`);
  return { actor: cleanInline(options.actor), decidedAt: timestamp(), evidence: cleanInline(options.evidence), provenance: 'human-decision-record; actor is not authenticated by this local command' };
}
async function writeRules(root, rules, options, kind) {
  assertNoSecrets(JSON.stringify(rules));
  const errors = await validatePlatformRules(rules);
  if (errors.length) throw new Error(`基盤の決め事が形に合いません: ${errors.join('; ')}`);
  const path = pathInside(root, PLATFORM_FILE, 'platform rules');
  await writeJson(path, rules);
  const record = { schemaVersion: 1, kind: `platform-${kind}`, platform: rules.platform, environments: rules.environments.map((item) => ({ id: item.id, role: item.role, agentMayDeploy: item.rules.agentMayDeploy, agentMayRun: item.rules.agentMayRun, agentMayStartCluster: item.rules.agentMayStartCluster === true, deployBy: item.rules.deployBy })), targets: rules.targets, approval: rules.approval, rulesSha256: sha256(await readFile(path)), note: '決め事の作成・変更の記録。確認の記録はこの変更で無効になる（指紋が変わる）。' };
  const recordPath = pathInside(root, `${DECISION_RECORDS}/${compactTimestamp()}-platform-${kind}.json`, 'decision record');
  await writeJson(recordPath, record);
  const summary = await platformSummary(root);
  console.log(JSON.stringify({ ...summary, decisionRecord: recordPath.slice(root.length + 1).replaceAll('\\', '/') }, null, 2));
  return summary;
}
async function readInput(root, options) {
  const file = cleanInline(options.file);
  if (!file) throw new Error('--file に環境の一覧（JSON）を指定してください。');
  const value = await readJson(pathInside(root, file, 'platform input'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('--file の中身はオブジェクトです。');
  return value;
}
export async function platformInit(root, options = {}) {
  if (await exists(join(root, PLATFORM_FILE))) throw new Error(`${PLATFORM_FILE} は既にあります。変える時は platform update を使ってください。`);
  const input = await readInput(root, options);
  const rules = { schemaVersion: 1, platform: { ...(input.platform ?? {}), source: { kind: 'local' } }, environments: input.environments, targets: input.targets ?? {}, approval: decisionBlock({ ...options, command: 'init' }) };
  return writeRules(root, rules, options, 'init');
}
export async function platformUpdate(root, options = {}) {
  if (!(await exists(join(root, PLATFORM_FILE)))) throw new Error(`${PLATFORM_FILE} がありません。最初は platform init を使ってください。`);
  const current = await loadPlatformRules(root);
  const input = await readInput(root, options);
  const rules = { schemaVersion: 1, platform: { ...(current.rules?.platform ?? {}), ...(input.platform ?? {}), source: { kind: 'local' } }, environments: input.environments ?? current.rules?.environments, targets: input.targets ?? current.rules?.targets ?? {}, approval: decisionBlock({ ...options, command: 'update' }) };
  return writeRules(root, rules, options, 'update');
}
// 共有の決め事を写す。期待する指紋は利用者の判断の記録から渡す（AIが自分で計算した値は使わない）。
export async function platformImport(root, options = {}) {
  const source = cleanInline(options.source), expected = cleanInline(options.sha256).toLowerCase();
  if (!source) throw new Error('--source に共有の決め事のファイルを指定してください。');
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('--sha256 に、利用者の判断の記録にある指紋（64桁）を指定してください。');
  const bytes = await readFile(resolve(root, source));
  const actual = sha256(bytes);
  if (actual !== expected) throw new Error(`共有の決め事の指紋が一致しません（期待 ${expected.slice(0, 12)}…、実際 ${actual.slice(0, 12)}…）。取り込みを止めました。`);
  const input = JSON.parse(bytes.toString('utf8'));
  const rules = { schemaVersion: 1, platform: { ...(input.platform ?? {}), source: { kind: 'import', path: source, sha256: actual } }, environments: input.environments, targets: { ...(input.targets ?? {}), ...(options.targets ? JSON.parse(String(options.targets)) : {}) }, approval: decisionBlock({ ...options, command: 'import' }) };
  return writeRules(root, rules, options, 'import');
}
export async function platformSummary(root) {
  const platform = await loadPlatformRules(root);
  if (platform.status !== 'ok') return { status: platform.status, errors: platform.errors, legacyWithoutRules: LEGACY_WITHOUT_RULES };
  const { rules } = platform;
  return {
    status: 'ok', platformId: rules.platform.id, version: rules.platform.version, source: rules.platform.source ?? null, sha256: platform.sha256,
    environments: rules.environments.map((item) => ({ id: item.id, role: item.role, agentMayDeploy: item.rules.agentMayDeploy, agentMayRun: item.rules.agentMayRun, agentMayStartCluster: item.rules.agentMayStartCluster === true, deployBy: item.rules.deployBy, route: item.rules.route ?? null, match: item.match })),
    targets: rules.targets, approval: rules.approval,
  };
}
export async function platformShow(root) {
  const summary = await platformSummary(root);
  console.log(JSON.stringify(summary, null, 2));
  return summary;
}
// 作業の状況の表示に添える1行。
export async function platformStatusLine(root) {
  const platform = await loadPlatformRules(root);
  if (platform.status === 'absent') return `基盤の決め事: 未設定（配備・実行は、配備先の名前が dev の1つだけで、プロファイルを明示（--profile 名前）した時だけ通す。設定は node tools/harness.mjs platform init）`;
  if (platform.status === 'invalid') return `基盤の決め事: 読めません（配備・実行は本番扱いで止まります）: ${platform.errors[0] ?? ''}`;
  const deployable = platform.rules.environments.filter((item) => item.rules.agentMayDeploy).map((item) => item.id);
  const clusters = platform.rules.environments.filter((item) => item.role !== 'production' && item.rules.agentMayStartCluster === true).map((item) => item.id);
  return `基盤の決め事: ${platform.rules.platform.id}（環境 ${platform.rules.environments.map((item) => `${item.id}=${roleLabel(item.role)}`).join('・')}。AIが配備できる環境: ${deployable.join('・') || 'なし'}）。AIがクラスターを起動できる環境: ${clusters.join('・') || 'なし（利用者に確かめる）'}`;
}
