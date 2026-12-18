// 案件の board の読み取りの集約。
// 作業記録・task・駆動役の状態・依頼の未回答の質問・製品文書・テストの計画と結果・配備の記録を読み、画面が使う形にまとめる。
// ファイルは一切書かない（lock も作らない）。読めないファイルは errors に { path, reason } で入れ、ほかは返す（全体を例外で止めない）。
// 網羅の報告を書く関数（test-spec.mjs の coverageReport など）は呼ばない。import は node: と既存の tools/lib/ だけ。
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve, win32 } from 'node:path';
import { cleanInline, parseFrontmatter, pathInside } from './shared.mjs';
import { currentCheckpoint, sessionRecords } from './session-state.mjs';
import { taskRecords } from './tasks.mjs';
import { FORMAT3_DIRECTORY, productDocumentFiles } from './document-shape.mjs';
import { isFormat3Document } from './document-format.mjs';
import { assertRelative, featureName, parseTestSpec } from './test-spec.mjs';
import { DEPLOYMENT_RECORDS } from './platform.mjs';
import { bindingLabel, overlapLabel, workState } from './work-state.mjs';
import { seenLabel } from './work-claims.mjs';

// 1 つのファイルとして読む大きさの上限。これを超える記録は errors に入れて読まない。
export const BOARD_FILE_LIMIT = 2 * 1024 * 1024;
const SUMMARY_LIMIT = 300;
const RISK_ORDER = ['low', 'medium', 'high'];
const TASK_STATUSES = ['planned', 'ready', 'running', 'verifying', 'blocked', 'done', 'cancelled'];

// readProductDocument が本文を返す場所。docs/product/ の下の .md と、テストの計画・結果、配備の記録だけ。
const READABLE = Object.freeze([
  /^docs\/product\/.+\.md$/,
  /^work\/quality\/[^/]+\.(?:json|md)$/,
  /^work\/evidence\/[^/]+-テスト結果\.(?:json|md)$/,
  /^work\/evidence\/deployments\/[^/]+\.(?:json|md)$/,
]);

const short = (value, limit = SUMMARY_LIMIT) => cleanInline(String(value ?? '')).slice(0, limit);
const message = error => short(error?.message ?? error, 500) || '理由不明';
const scalar = value => {
  if (typeof value !== 'string') return value ?? null;
  if (value.startsWith('"')) { try { const parsed = JSON.parse(value); if (typeof parsed === 'string') return parsed; } catch { /* 原文のまま返す */ } }
  return value;
};

/** dir（root からの相対）の直下の通常のファイル名を返す。無いフォルダーは []。リンクは辿らずに errors へ入れる。 */
async function regularFiles(root, dir, test, errors) {
  let entries;
  try { entries = await readdir(pathInside(root, dir), { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    errors.push({ path: dir, reason: `フォルダーを読めない: ${message(error)}` });
    return [];
  }
  const names = [];
  for (const entry of entries) {
    if (!test(entry.name)) continue;
    if (entry.isSymbolicLink()) { errors.push({ path: `${dir}/${entry.name}`, reason: 'リンクは辿らない' }); continue; }
    if (entry.isFile()) names.push(entry.name);
  }
  return names.sort();
}

async function readText(root, path) {
  const absolute = pathInside(root, path);
  const info = await lstat(absolute);
  if (info.isSymbolicLink()) throw new Error('リンクは辿らない');
  if (!info.isFile()) throw new Error('通常のファイルではない');
  if (info.size > BOARD_FILE_LIMIT) throw new Error(`大きすぎる（上限 ${BOARD_FILE_LIMIT} バイト）`);
  return (await readFile(absolute, 'utf8')).replace(/^﻿/, '');
}

async function readJsonRecord(root, path, errors) {
  try { return JSON.parse(await readText(root, path)); }
  catch (error) { errors.push({ path, reason: error instanceof SyntaxError ? `JSON を読めない: ${message(error)}` : message(error) }); return undefined; }
}

const relativeOf = (root, absolute) => absolute.slice(resolve(root).length + 1).replaceAll('\\', '/');

// ---- 作業記録と task ----------------------------------------------------------

// sessionRecords が例外で止まった時（.md の名前のフォルダー・壊れた product.config.json など）に、読める作業記録だけを同じ形で読む。
async function lenientSessions(root, errors) {
  const records = [];
  for (const name of await regularFiles(root, 'work/sessions', name => name.endsWith('.md') && name.toLowerCase() !== 'readme.md', [])) {
    const path = `work/sessions/${name}`;
    try {
      const text = await readText(root, path);
      const fields = parseFrontmatter(text);
      if (fields.id) records.push({ ...fields, path: pathInside(root, path), ...currentCheckpoint(text) });
    } catch { /* 下の検査で errors に入る */ }
  }
  return records.sort((a, b) => (b.updated || '').localeCompare(a.updated || '') || a.id.localeCompare(b.id));
}

async function readSessions(root, errors) {
  let records;
  try { records = await sessionRecords(root); }
  catch (error) {
    errors.push({ path: 'work/sessions', reason: `作業記録の一覧の読み取りに失敗（読める記録だけを出す）: ${message(error)}` });
    records = await lenientSessions(root, errors);
  }
  // sessionRecords は frontmatter に id の無い記録を黙って飛ばす。壊れた frontmatter として errors に出す。
  const known = new Set(records.map(record => relativeOf(root, record.path)));
  for (const name of await regularFiles(root, 'work/sessions', name => name.endsWith('.md') && name.toLowerCase() !== 'readme.md', errors)) {
    const path = `work/sessions/${name}`;
    if (known.has(path)) continue;
    try {
      const fields = parseFrontmatter(await readText(root, path));
      if (!fields.id) errors.push({ path, reason: 'frontmatter を読めない（id が無い）' });
    } catch (error) { errors.push({ path, reason: message(error) }); }
  }
  return records;
}

// task の frontmatter を緩く読む（taskRecords が 1 件の不正で全体を拒んだ時に、件数だけでも出すため）。
async function lenientTasks(root, errors) {
  const tasks = [];
  for (const name of await regularFiles(root, 'work/tasks', name => name.endsWith('.md') && name.toLowerCase() !== 'readme.md', errors)) {
    const path = `work/tasks/${name}`;
    try {
      const fields = parseFrontmatter(await readText(root, path));
      if (!fields.id) { errors.push({ path, reason: 'frontmatter を読めない（id が無い）' }); continue; }
      let touches = [];
      try { const parsed = JSON.parse(fields.touches ?? '[]'); if (Array.isArray(parsed)) touches = parsed.filter(value => typeof value === 'string'); } catch { /* 読めない touches は空として扱う */ }
      tasks.push({ id: scalar(fields.id), session: scalar(fields.session), status: scalar(fields.status), risk: scalar(fields.risk), touches });
    } catch (error) { errors.push({ path, reason: message(error) }); }
  }
  return tasks;
}

async function readTasks(root, errors) {
  try { return { tasks: await taskRecords(root), checked: true }; }
  catch (error) {
    errors.push({ path: 'work/tasks', reason: `task の検査に失敗（件数は検査なしで読んだ値）: ${message(error)}` });
    return { tasks: await lenientTasks(root, errors), checked: false };
  }
}

function taskSummary(tasks, checked) {
  const counts = Object.fromEntries(TASK_STATUSES.map(status => [status, 0]));
  let maxRisk = null;
  const touches = new Set();
  for (const task of tasks) {
    if (Object.hasOwn(counts, task.status)) counts[task.status] += 1;
    else counts[task.status] = (counts[task.status] ?? 0) + 1;
    if (RISK_ORDER.includes(task.risk) && (maxRisk === null || RISK_ORDER.indexOf(task.risk) > RISK_ORDER.indexOf(maxRisk))) maxRisk = task.risk;
    for (const touch of Array.isArray(task.touches) ? task.touches : []) touches.add(touch);
  }
  return { total: tasks.length, counts, maxRisk, touches: [...touches].sort(), ids: tasks.map(task => task.id).sort(), checked };
}

function sessionCard(root, record, tasks, checked) {
  const focus = scalar(record.focus_task);
  return {
    id: record.id, title: scalar(record.title) ?? record.id, status: scalar(record.status) ?? null, phase: scalar(record.phase) ?? null,
    gate: scalar(record.gate) ?? null, gate_status: scalar(record.gate_status) ?? null, requirement: scalar(record.requirement) ?? null,
    focus_task: focus && focus !== 'unassigned' ? focus : null, updated: scalar(record.updated) ?? null,
    path: relativeOf(root, record.path), current: record.current, next: record.next, blocker: record.blocker,
    tasks: taskSummary(tasks.filter(task => task.session === record.id), checked),
  };
}

// ---- 番・持ち主・現在地（進行中の作業記録） -------------------------------------
// workState（開始時の文と同じ導き方。git は 3 回まで・合計 5 秒まで）の sessions[i] から、カードに出す欄を作る。
const OWNER_STATE_LABELS = { responding: '応答中', idle: '応答を終えた', stale: '止まっている' };
const shortHead = value => /^[0-9a-f]{40,64}$/.test(String(value ?? '')) ? String(value).slice(0, 7) : (value ?? null);
function ownershipOf(session) {
  const owner = session.owner;
  const p = session.position;
  return {
    turn: session.turn ? { kind: session.turn.kind, label: session.turn.label, next: short(session.turn.next) } : null,
    owner: owner
      ? { provider: short(owner.provider, 40), state: owner.state, stateLabel: OWNER_STATE_LABELS[owner.state] ?? '不明', lastSeen: owner.lastSeen ?? null, lastSeenLabel: seenLabel(owner.lastSeen, '未記録') }
      : { provider: null, state: 'none', stateLabel: '無し', lastSeen: null, lastSeenLabel: null },
    position: p ? {
      recordBranch: short(p.recordBranch, 120), recordHead: shortHead(p.recordHead), currentBranch: p.currentBranch === null ? null : short(p.currentBranch, 120), currentHead: shortHead(p.currentHead),
      inBranch: p.inBranch, commits: p.thisWorkCommitCount, commitList: p.thisWorkCommits, otherCommits: p.otherCommitCount, dirty: p.thisWorkDirty, unknownDirty: p.unknownDirty, reason: p.reason,
    } : null,
    overlaps: (session.overlaps ?? []).map(overlapLabel),
    lastBinding: bindingLabel(session.lastBinding) || null,
  };
}
async function attachOwnership(root, sessions, errors) {
  if (!sessions.some(session => session.status === 'active')) return;
  let state;
  // board はどの会話にも属さないので環境の注目を読まず、カードに使わない task の完了の検証を省く。
  try { state = await workState(root, { all: true, ignoreEnvSession: true, skipTaskVerification: true }); }
  catch (error) { errors.push({ path: 'work/sessions', reason: `番・持ち主・現在地を読めない: ${message(error)}` }); return; }
  const byId = new Map(state.sessions.map(session => [session.id, session]));
  for (const card of sessions) if (byId.has(card.id)) card.ownership = ownershipOf(byId.get(card.id));
}

// ---- 人の判断待ち --------------------------------------------------------------

async function readDriveWaiting(root, errors) {
  const waiting = [];
  for (const name of await regularFiles(root, 'work/drive', name => name.endsWith('.json'), errors)) {
    const path = `work/drive/${name}`;
    const state = await readJsonRecord(root, path, errors);
    if (state === undefined) continue;
    if (!state || typeof state !== 'object' || Array.isArray(state)) { errors.push({ path, reason: '駆動役の状態の形が違う' }); continue; }
    const session = typeof state.session === 'string' && state.session ? state.session : name.slice(0, -'.json'.length);
    if (state.status === 'awaiting-human') {
      waiting.push({ kind: 'drive', session, status: state.status, code: null, summary: '駆動役が人の確認を待っています（全 task の完了・審判の後）', path });
    } else if (state.status === 'stopped' && state.reason && typeof state.reason === 'object') {
      const code = typeof state.reason.code === 'string' ? state.reason.code : null;
      waiting.push({ kind: 'drive', session, status: state.status, code, summary: short(`駆動役が止まりました${code ? `（${code}）` : ''}: ${state.reason.text ?? ''}`), path });
    }
  }
  return waiting;
}

async function readIntakeWaiting(root, errors) {
  const waiting = [];
  let entries;
  try { entries = await readdir(pathInside(root, 'docs/product/intake'), { withFileTypes: true }); }
  catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') errors.push({ path: 'docs/product/intake', reason: `フォルダーを読めない: ${message(error)}` });
    return waiting;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (entry.isSymbolicLink()) { errors.push({ path: `docs/product/intake/${entry.name}`, reason: 'リンクは辿らない' }); continue; }
    if (!entry.isDirectory()) continue;
    const path = `docs/product/intake/${entry.name}/intake.json`;
    try { await lstat(pathInside(root, path)); } catch (error) { if (error.code === 'ENOENT') continue; }
    const manifest = await readJsonRecord(root, path, errors);
    if (manifest === undefined) continue;
    if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.questions)) { errors.push({ path, reason: '依頼の記録の形が違う（questions が無い）' }); continue; }
    const open = manifest.questions.filter(question => question && typeof question === 'object' && question.status !== 'answered');
    if (!open.length) continue;
    waiting.push({
      kind: 'intake', session: typeof manifest.sessionId === 'string' ? manifest.sessionId : null, intake: typeof manifest.id === 'string' ? manifest.id : entry.name,
      summary: short(`依頼「${manifest.title ?? entry.name}」に未回答の質問が ${open.length} 件あります`), path,
      questions: open.map(question => ({ id: String(question.id ?? ''), question: short(question.question, 500), material: question.material !== false, resolutionOwner: question.resolutionOwner ?? null })),
    });
  }
  return waiting;
}

// ---- 製品文書とテスト -----------------------------------------------------------

function documentTitle(text) {
  const fields = parseFrontmatter(text);
  if (fields.title) return short(scalar(fields.title), 200);
  const heading = text.replaceAll('\r\n', '\n').match(/^# (.+)$/m);
  return heading ? short(heading[1], 200) : null;
}

async function readDocuments(root, errors, options) {
  let listed;
  try { listed = await productDocumentFiles(root); }
  catch (error) { errors.push({ path: 'docs/product', reason: `製品文書の一覧を読めない: ${message(error)}` }); return []; }
  for (const path of listed.skipped) errors.push({ path, reason: 'リンクは辿らない' });
  const documents = [];
  for (const file of listed.files) {
    let text;
    try { text = await readText(root, file.path); }
    catch (error) { errors.push({ path: file.path, reason: message(error) }); documents.push({ path: file.path, role: file.role, title: null, unreadable: true }); continue; }
    // 形 3 の要件の正本（AI が読み書きする物）は一覧に出さない。人が読むのは下の表示（パスを指せば正本も読める）。
    if (file.path.startsWith(`${FORMAT3_DIRECTORY}/`) && isFormat3Document(text)) continue;
    documents.push({ path: file.path, role: file.role, title: documentTitle(text) });
  }
  documents.push(...await readRequirementViewDocuments(root, errors, options));
  return documents;
}

// 形 3 の要件の表示のうち、人が読む物（承認の 1 枚・要求一覧・追跡表・設計一覧・前提の台帳・点検の結果）。表示/ の直下の .md だけ。
// 設計一覧は答え待ちの間も出す（下の WITHHELD_VIEW に入れない）。
export const REQUIREMENT_VIEW_ROLE = '要件の表示（形 3）';
const HUMAN_VIEW = /^(?:承認の1枚-.+|要求一覧|追跡表|設計一覧|前提の台帳|点検の結果)\.md$/;
// 回答用紙に答え待ちで伏せた行がある間、一覧に出さない表示（AI の案がそのまま読める物。引き継ぐ人・設計の担当が読むので、表示そのものは伏せない）。
const WITHHELD_VIEW = /^(?:要求一覧|追跡表|前提の台帳)\.md$/;
/** 伏せた表示を一覧に出さない間に、一覧に出す 1 行。 */
export const REQUIREMENT_VIEWS_WITHHELD_NOTE = '答え待ちの問いがある間は、前提の台帳・追跡表・要求一覧は出しません（答える前に AI の案が見えるため）。';
async function readRequirementViewDocuments(root, errors, { withhold = false } = {}) {
  const dir = `${FORMAT3_DIRECTORY}/表示`;
  const names = await regularFiles(root, dir, name => HUMAN_VIEW.test(name) && !(withhold && WITHHELD_VIEW.test(name)), errors);
  const order = name => (name.startsWith('承認の1枚-') ? 0 : 1);
  const documents = [];
  for (const name of names.sort((a, b) => order(a) - order(b) || a.localeCompare(b, 'ja'))) {
    const path = `${dir}/${name}`;
    try { documents.push({ path, role: REQUIREMENT_VIEW_ROLE, title: documentTitle(await readText(root, path)) ?? name.replace(/\.md$/, '') }); }
    catch (error) { errors.push({ path, reason: message(error) }); documents.push({ path, role: REQUIREMENT_VIEW_ROLE, title: null, unreadable: true }); }
  }
  return documents;
}

const newestFirst = (a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || b.path.localeCompare(a.path);

// 形 3 の要求ごとのテスト仕様（REQ-NN-<題>-テスト仕様.md）に、要求の ID と、要求の属するまとまり（審判・testspec contract・plan と同じ規則）を添える。
// まとまりごとに分けて見せ、別のまとまりの試験を混ぜないため。まとまりが決まらない仕様書は unit: null（requirements check が失敗にする）。
async function markRequirementSpecs(root, specs, errors) {
  const { designSource, unitRequirementTestSpecs } = await import('./design-documents.mjs');
  const sources = specs.map(spec => designSource(spec.path, spec.text)).filter(source => source?.role === 'test');
  if (!sources.length) return;
  const unitOf = new Map();
  try {
    const { parseRequirementSet, readRequirementSources } = await import('./requirements-model.mjs');
    const model = parseRequirementSet(await readRequirementSources(pathInside(root, FORMAT3_DIRECTORY)));
    for (const unit of model.units) for (const entry of unitRequirementTestSpecs(model, unit.name, sources)) unitOf.set(entry.path, unit.name);
  } catch (error) { errors.push({ path: FORMAT3_DIRECTORY, reason: `要求ごとのテスト仕様のまとまりを決められない: ${message(error)}` }); }
  for (const source of sources) {
    const spec = specs.find(item => item.path === source.path);
    spec.requirement = source.fileId ?? source.id;
    spec.unit = unitOf.get(source.path) ?? null;
  }
}

async function readTests(root, errors) {
  const specs = [];
  for (const name of await regularFiles(root, 'docs/product/tests', name => name.endsWith('-テスト仕様.md'), errors)) {
    const path = `docs/product/tests/${name}`;
    try {
      const text = await readText(root, path);
      const spec = parseTestSpec(text, path);
      specs.push({
        path, feature: spec.feature, problems: spec.problems.length, text,
        cases: spec.cases.map(tc => ({ id: tc.id, layer: tc.layer, level: tc.level, targets: tc.targets, environment: tc.environment, expected: tc.expected, automation: tc.automation, status: tc.status })),
      });
    } catch (error) { errors.push({ path, reason: message(error) }); }
  }
  await markRequirementSpecs(root, specs, errors);
  for (const spec of specs) delete spec.text;
  const plans = [];
  for (const name of await regularFiles(root, 'work/quality', name => /-テスト計画-.+\.json$/.test(name), errors)) {
    const path = `work/quality/${name}`;
    const plan = await readJsonRecord(root, path, errors);
    if (plan === undefined) continue;
    if (!plan || typeof plan !== 'object' || !Array.isArray(plan.selected)) { errors.push({ path, reason: 'テスト計画の形が違う（selected が無い）' }); continue; }
    plans.push({
      path, feature: plan.feature ?? featureName(name), size: plan.size ?? null, createdAt: plan.createdAt ?? null, spec: plan.spec?.path ?? null,
      selected: plan.selected, skipped: Array.isArray(plan.skipped) ? plan.skipped : [], gaps: Array.isArray(plan.gaps) ? plan.gaps : [],
    });
  }
  const results = [];
  for (const name of await regularFiles(root, 'work/evidence', name => name.endsWith('-テスト結果.json'), errors)) {
    const path = `work/evidence/${name}`;
    const report = await readJsonRecord(root, path, errors);
    if (report === undefined) continue;
    if (!report || typeof report !== 'object' || !Array.isArray(report.results)) { errors.push({ path, reason: 'テスト結果の形が違う（results が無い）' }); continue; }
    results.push({
      path, feature: report.feature ?? null, date: report.date ?? null, createdAt: report.createdAt ?? null, overall: report.overall ?? null,
      counts: report.counts ?? null, plan: report.plan?.path ?? null, results: report.results, notRun: Array.isArray(report.notRun) ? report.notRun : [],
    });
  }
  return { specs, plans: plans.sort(newestFirst), results: results.sort(newestFirst) };
}

// ---- 配備の記録 ----------------------------------------------------------------

const DEPLOYMENT_NAME = /^(\d{8}-\d{6}-\d{3})-(.+?)(-check|-outcome)?\.(json|md)$/;

async function readDeployments(root, errors) {
  const deployments = [];
  for (const name of await regularFiles(root, DEPLOYMENT_RECORDS, name => /\.(?:json|md)$/i.test(name), errors)) {
    const path = `${DEPLOYMENT_RECORDS}/${name}`;
    const match = name.match(DEPLOYMENT_NAME);
    const kind = !match ? 'other' : match[3] === '-check' ? 'check' : match[3] === '-outcome' ? 'outcome' : match[4] === 'json' ? 'allowance' : 'other';
    const entry = { path, kind, time: match ? match[1] : null, target: match ? match[2] : null };
    if (name.endsWith('.json')) {
      const record = await readJsonRecord(root, path, errors);
      if (record === undefined) entry.unreadable = true;
      else if (record && typeof record === 'object') {
        for (const key of ['action', 'target', 'profile', 'allowedAt', 'result']) if (typeof record[key] === 'string') entry[key] = short(record[key]);
      }
    } else {
      try { entry.title = documentTitle(await readText(root, path)); }
      catch (error) { errors.push({ path, reason: message(error) }); entry.unreadable = true; }
    }
    deployments.push(entry);
  }
  return deployments.sort((a, b) => (b.time ?? '').localeCompare(a.time ?? '') || b.path.localeCompare(a.path));
}

// ---- 公開の関数 ----------------------------------------------------------------

/**
 * 案件の board の読み取りの集約。root は案件の根。ファイルは書かない。
 * 戻り値 { sessions, waiting, documents, tests: { specs, plans, results }, deployments, errors }。
 * errors は読めなかったファイルの { path, reason }（path は root からの相対）。ほかの値はその分を除いて返す。
 * withholdRequirementViews が真なら、形 3 の要件の表示のうち前提の台帳・追跡表・要求一覧を documents に出さない
 * （回答用紙に答え待ちで伏せた行がある間。決めるのは board のサーバー。承認の 1 枚と点検の結果は出す）。
 */
export async function readProjectBoardState(root, { withholdRequirementViews = false } = {}) {
  const errors = [];
  const guarded = async (label, fallback, action) => {
    try { return await action(); } catch (error) { errors.push({ path: label, reason: message(error) }); return fallback; }
  };
  const records = await guarded('work/sessions', [], () => readSessions(root, errors));
  const { tasks, checked } = await guarded('work/tasks', { tasks: [], checked: false }, () => readTasks(root, errors));
  const sessions = records.map(record => sessionCard(root, record, tasks, checked));
  await attachOwnership(root, sessions, errors);
  const gateWaiting = sessions.filter(session => session.gate_status === 'pending').map(session => ({
    kind: 'gate', session: session.id, gate: session.gate, summary: short(`「${session.title}」の ${session.gate ?? '（不明）'} が人の判断待ちです`), path: session.path,
  }));
  const driveWaiting = await guarded('work/drive', [], () => readDriveWaiting(root, errors));
  const intakeWaiting = await guarded('docs/product/intake', [], () => readIntakeWaiting(root, errors));
  const documents = await guarded('docs/product', [], () => readDocuments(root, errors, { withhold: withholdRequirementViews === true }));
  const tests = await guarded('tests', { specs: [], plans: [], results: [] }, () => readTests(root, errors));
  const deployments = await guarded(DEPLOYMENT_RECORDS, [], () => readDeployments(root, errors));
  return { sessions, waiting: [...gateWaiting, ...driveWaiting, ...intakeWaiting], documents, tests, deployments, errors };
}

/** Markdown を本文と Mermaid の囲み（```mermaid / ~~~mermaid）に分ける。ほかの囲みは本文のまま。閉じない囲みは文書の終わりまで。 */
export function splitMermaidBlocks(text) {
  const blocks = [];
  let buffer = [], fence = null, mermaid = false;
  const flush = kind => {
    const joined = buffer.join('\n');
    if (kind === 'mermaid' || joined.trim()) blocks.push({ kind, text: joined });
    buffer = [];
  };
  for (const line of String(text).replaceAll('\r\n', '\n').split('\n')) {
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
        fence = null;
        if (mermaid) { mermaid = false; flush('mermaid'); } else buffer.push(line);
        continue;
      }
      buffer.push(line);
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/);
    if (open) {
      fence = open[1];
      if (open[2].toLowerCase() === 'mermaid') { flush('markdown'); mermaid = true; continue; }
    }
    buffer.push(line);
  }
  flush(mermaid ? 'mermaid' : 'markdown');
  return blocks;
}

/**
 * 許可した場所の中の文書の本文を返す。{ path, text, blocks }。blocks は .md なら markdown / mermaid の並び、.json なら [{ kind: 'json', text }]。
 * 許可する場所: docs/product/ の下の .md、work/quality/ 直下の .json・.md、work/evidence/ 直下の *-テスト結果.json・.md、work/evidence/deployments/ 直下の .json・.md。
 * 絶対パス・..・\・場所の外・リンク（途中のフォルダーを含む。realpath でも確かめる）・通常のファイルでないもの・大きすぎるものは例外。
 */
export async function readProductDocument(root, relativePath) {
  if (typeof relativePath !== 'string' || isAbsolute(relativePath) || win32.isAbsolute(relativePath)) throw new Error(`文書のパスは案件の根からの相対で指定してください: ${String(relativePath)}`);
  const path = assertRelative(relativePath, '文書のパス');
  if (!READABLE.some(pattern => pattern.test(path))) throw new Error(`board が読める場所の外です: ${path}`);
  const base = resolve(root);
  let absolute;
  try { absolute = pathInside(base, path, '文書のパス'); }
  catch { throw new Error(`リンクで外を指す文書か、案件の外の文書は読めません: ${path}`); }
  let current = base;
  for (const part of path.split('/')) {
    current = join(current, part);
    let info;
    try { info = await lstat(current); } catch (error) { if (error.code === 'ENOENT') throw new Error(`文書が見つかりません: ${path}`); throw error; }
    if (info.isSymbolicLink()) throw new Error(`リンクを通る文書は読めません: ${path}`);
  }
  const [realRoot, realTarget] = [await realpath(base), await realpath(absolute)];
  const expected = join(realRoot, ...path.split('/'));
  const same = process.platform === 'win32' ? expected.toLowerCase() === realTarget.toLowerCase() : expected === realTarget;
  if (!same) throw new Error(`リンクで外を指す文書は読めません: ${path}`);
  const info = await stat(realTarget);
  if (!info.isFile()) throw new Error(`通常のファイルではありません: ${path}`);
  if (info.size > BOARD_FILE_LIMIT) throw new Error(`文書が大きすぎます（上限 ${BOARD_FILE_LIMIT} バイト）: ${path}`);
  const text = (await readFile(realTarget, 'utf8')).replace(/^﻿/, '');
  return { path, text, blocks: /\.md$/i.test(path) ? splitMermaidBlocks(text) : [{ kind: 'json', text }] };
}
