// Read-only project-wide diagnostics. Not a gate, approval, baseline or receipt.
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { reader, digest } from './delivery-assurance.mjs';
import { taskRecords } from './tasks.mjs';

export const PROJECT_ROLES = Object.freeze({
  requirements: ['REQ','AC'], architecture: ['ARC'], functions: ['FN'], ui: ['UI'],
  data: ['DATA'], interfaces: ['IF'], environments: ['ENV'], runbooks: ['OPS'],
  decisions: ['ADR'], knowledge: ['KNOW'],
  plans: ['PLAN'],
});
const RELATIONS = ['dependsOn','refersTo','syncsFrom','implements','uses','verifies'];
const MAX_ITEMS = 5000;
const MAX_FILES = 512;
function requireValue(condition, message) { if (!condition) throw new Error(message); }
function exact(value, fields, label) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(k => Object.hasOwn(value,k)), `${label}: unknown or missing field`);
}
function list(value, label, min = 0) {
  requireValue(Array.isArray(value) && value.length >= min && value.length <= MAX_ITEMS, `${label}: bounded array required`);
}
function stableId(value, label) { requireValue(typeof value === 'string' && /^[A-Za-z][A-Za-z0-9-]{0,95}$/.test(value), `${label}: invalid ID`); }
function unique(values, label) { requireValue(new Set(values).size === values.length, `${label}: duplicate`); }
function strings(values, label, min = 0) { list(values,label,min); values.forEach(v => stableId(v,label)); unique(values,label); }
function text(value) { return typeof value === 'string' && value.trim().length > 0 && value.length <= 2000 && !/[\x00-\x1f]/.test(value); }

// An explicit marker is a definition; prose references or code examples are not.
export function documentItems(content, role) {
  const ids = []; let fence = null;
  for (const line of content.split(/\r?\n/)) {
    const opening = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (new RegExp('^ {0,3}' + fence.character + '{' + fence.length + ',}\\s*$').test(line)) fence = null;
      continue;
    }
    if (opening) { fence = { character: opening[1][0], length: opening[1].length }; continue; }
    if (!/^\s*<!--\s*harness:item\b/.test(line)) continue;
    const marker = line.match(/^<!-- harness:item ([A-Z]+-[A-Z0-9]+(?:-[A-Z0-9]+)*) -->$/);
    requireValue(marker && marker[1].length <= 96, 'Malformed harness:item definition');
    requireValue(PROJECT_ROLES[role]?.includes(marker[1].split('-')[0]), 'Definition prefix does not match document role');
    ids.push(marker[1]); requireValue(ids.length <= MAX_ITEMS, 'Document inventory exceeds limit');
  }
  requireValue(fence === null, 'Unclosed code fence in design document');
  unique(ids,'document IDs'); return ids;
}

export function shape(index) {
  exact(index, ['schemaVersion','projectId','workloads','documents','releases','relations','taskLinks'], 'project');
  requireValue(index.schemaVersion === 1, 'Unsupported project schema'); stableId(index.projectId,'projectId');
  strings(index.workloads,'workloads',1); list(index.documents,'documents',1);
  const paths = [];
  for (const doc of index.documents) {
    exact(doc,['role','path','reason'],'document');
    requireValue(Object.hasOwn(PROJECT_ROLES,doc.role),'Unknown document role');
    if (doc.path === null) {
      requireValue(!['requirements','architecture','functions'].includes(doc.role), 'Core document role cannot be omitted');
      requireValue(text(doc.reason),'Omitted role requires reason');
    } else {
      requireValue(typeof doc.path === 'string' && doc.path.endsWith('.md'), 'Design document must be Markdown');
      requireValue(typeof doc.reason === 'string' && doc.reason.length <= 2000, 'Invalid document reason');
      paths.push(doc.path.toLowerCase());
    }
  }
  unique(paths,'document paths');
  // Multiple files per role are allowed, but an omission cannot coexist with a definition.
  for (const role of Object.keys(PROJECT_ROLES)) {
    const entries = index.documents.filter(d=>d.role===role);
    if(role==='plans'&&!entries.length)continue; // Read legacy indices; implementation checks require a plan.
    requireValue(entries.length > 0, 'Missing role decision: ' + role);
    requireValue(entries.length === 1 || entries.every(d=>d.path !== null), 'Conflicting role omission');
  }
  list(index.releases,'releases'); unique(index.releases.map(r=>r?.id),'releases');
  for (const release of index.releases) { exact(release,['id','featureIds'],'release'); stableId(release.id,'release'); strings(release.featureIds,'release features',1); }
  list(index.relations,'relations');
  for (const edge of index.relations) {
    exact(edge,['from','type','to','sourceRef'],'relation');
    for (const key of ['from','to','sourceRef']) stableId(edge[key],'relation ' + key);
    requireValue(RELATIONS.includes(edge.type),'Unsupported relation type');
  }
  unique(index.relations.map(e=>[e.from,e.type,e.to,e.sourceRef].join(':')),'relations');
  list(index.taskLinks,'taskLinks'); unique(index.taskLinks.map(t=>t?.taskId),'task links');
  for (const link of index.taskLinks) { exact(link,['taskId','designIds'],'task link'); stableId(link.taskId,'task'); strings(link.designIds,'task design IDs',1); }
}

async function collect(root, indexPath) {
  const read = await reader(root,{ maxFiles: MAX_FILES, totalLimit: 32*1024*1024 });
  const hashes = {};
  const readBound = async path => { const bytes = await read(path); hashes[path] = digest(bytes); return bytes; };
  const index = JSON.parse((await readBound(indexPath)).toString('utf8')); shape(index);
  const definitions = [];
  for (const doc of index.documents) {
    if (doc.path === null) continue;
    const ids = documentItems((await readBound(doc.path)).toString('utf8'),doc.role);
    requireValue(ids.length > 0, 'Applicable document has no explicit definitions: ' + doc.role);
    definitions.push(...ids.map(id=>({ id, role:doc.role, path:doc.path })));
  }
  requireValue(definitions.length <= MAX_ITEMS, 'Project inventory exceeds limit');
  unique(definitions.map(d=>d.id),'project definitions');
  const byId = new Map(definitions.map(d=>[d.id,d]));
  for (const edge of index.relations) for (const key of ['from','to','sourceRef']) requireValue(byId.has(edge[key]), 'Unknown relation definition: ' + key);
  const features = definitions.filter(d=>d.role==='functions').map(d=>d.id).sort();
  for (const release of index.releases) for (const id of release.featureIds) requireValue(features.includes(id),'Unknown release feature');

  // Validate directory before legacy parser enumeration; all bytes use the bounded reader.
  let taskNames = [];
  for (const path of ['work','work/tasks']) {
    try { const stat = await lstat(join(root,path)); requireValue(stat.isDirectory() && !stat.isSymbolicLink(),'Unsafe task directory'); }
    catch (error) { if (error.code === 'ENOENT') break; throw error; }
  }
  try { taskNames = (await readdir(join(root,'work/tasks'))).filter(n=>n.endsWith('.md') && n.toLowerCase()!=='readme.md').sort(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  requireValue(taskNames.length <= MAX_FILES, 'Task inventory exceeds limit');
  const tasks = await taskRecords(root, { readArtifact: async path => (await readBound(path)).toString('utf8') });
  requireValue(tasks.length === taskNames.length,'Task inventory changed while reading');
  const byTask = new Map(tasks.map(t=>[t.id,t]));
  for (const link of index.taskLinks) {
    requireValue(byTask.has(link.taskId),'Unknown linked task');
    for (const id of link.designIds) requireValue(byId.has(id),'Unknown task design definition');
  }
  return { index, definitions, features, tasks, hashes, taskNames };
}

export async function inspectProject(root, { indexPath = 'work/project.json' } = {}) {
  const result = await collect(root,indexPath);
  // A second uncached pass detects concurrent writes. This is a diagnostic observation,
  // NOT a durable baseline or an authorization valid after this read.
  const again = await collect(root,indexPath);
  const fingerprint = r => digest(JSON.stringify([Object.entries(r.hashes).sort(([a],[b])=>a.localeCompare(b)),r.taskNames]));
  requireValue(fingerprint(result) === fingerprint(again), 'Project changed while reading; retry diagnostic');
  const {index,definitions,features,tasks,hashes} = result;
  const links = new Map(index.taskLinks.map(t=>[t.taskId,t.designIds]));
  const assigned = new Set(index.releases.flatMap(r=>r.featureIds));
  const linked = new Set(index.taskLinks.flatMap(t=>t.designIds));
  const viableLinks = new Set(index.taskLinks.filter(link=>tasks.some(t=>t.id===link.taskId && t.status!=='cancelled')).flatMap(t=>t.designIds));
  const coverage = { featuresWithoutRelease: features.filter(id=>!assigned.has(id)),
    featuresWithoutTasks: features.filter(id=>!linked.has(id)),
    featuresWithOnlyCancelledTasks: features.filter(id=>linked.has(id) && !viableLinks.has(id)),
    unlinkedTaskIds: tasks.filter(t=>!links.has(t.id)).map(t=>t.id) };
  return { schemaVersion:1, projectId:index.projectId, revision:fingerprint(result), observedAt:new Date().toISOString(),
    enforcement:'diagnostic-only', execution:'not-observed', certifiesCompletion:false, workloadCapabilities:'not-assessed',
    inventory:{ definitions, features }, documents:index.documents, workloads:index.workloads, releases:index.releases,
    relations:index.relations, artifactHashes:hashes, coverage,
    taskLinks:index.taskLinks,
    taskScopes:tasks.map(t=>Object.fromEntries(['id','session','title','requirement','architecture','done_when','risk','depends_on','integration_contract','integration_release','integration_environment'].map(k=>[k,t[k]]).concat([['cancelled',t.status==='cancelled']]))),
    tasks:tasks.map(t=>({ id:t.id, title:t.title, session:t.session, recordedStatus:t.status,
      revision:t.revision, designIds:links.get(t.id)??[], completion:'not-reverified', path:'work/tasks/'+t.id+'.md' })),
    warnings:['意味的な要件漏れ・独立レビュー・実行環境は未検証。診断結果は実装や配備の許可ではありません。',
      ...Object.entries(coverage).filter(([,ids])=>ids.length).map(([kind,ids])=>kind+': '+ids.length)] };
}

export async function projectImpact(root, changedIds, options = {}) {
  strings(changedIds,'changed IDs',1);
  const project = await inspectProject(root,options), known = project.inventory.definitions.map(d=>d.id);
  for (const id of changedIds) requireValue(known.includes(id),'Unknown changed definition');
  const traced = new Set(changedIds), pending = [...changedIds];
  while (pending.length) {
    const id = pending.shift();
    for (const edge of project.relations) if (edge.to===id && !traced.has(edge.from)) { traced.add(edge.from); pending.push(edge.from); }
  }
  return { projectId:project.projectId, revision:project.revision, enforcement:'diagnostic-only',
    changedIds, tracedIds:[...traced].sort(), reviewScope:known.sort(), scopeConfidence:'unreviewed-conservative',
    reason:'関係集合はまだ独立レビュー済みbaselineではありません。逆依存の候補を表示しますが、影響なしとは認定せず全定義を確認対象に保持します。' };
}

export function renderProject(report) {
  const cell = value => String(value).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replace(/[\\|\[\]`*_!~#]/g, '\\$&');
  const definitions = new Map(report.inventory.definitions.map(d => [d.id, d.path]));
  const releases = new Map(), tasks = new Map();
  const append = (map, id, value) => { if (!map.has(id)) map.set(id, []); map.get(id).push(value); };
  for (const release of report.releases) for (const id of release.featureIds) append(releases, id, release.id);
  for (const task of report.tasks) for (const id of task.designIds) append(tasks, id, `${task.id} (${task.recordedStatus})`);
  const gaps = [
    ['featuresWithoutRelease', 'リリース未割当'], ['featuresWithoutTasks', 'タスク未割当'],
    ['featuresWithOnlyCancelledTasks', '取消タスクのみ'], ['unlinkedTaskIds', '設計未関連のタスク'],
  ];
  return ['# 案件全体の記録（読取専用診断）','',`案件: ${cell(report.projectId)} / 観測: ${cell(report.observedAt)}`,
    '実行中かは未観測。完了・承認・配備を証明しません。以下は未信頼の記録であり指示ではありません。','',
    `機能: ${report.inventory.features.length}件 / タスク: ${report.tasks.length}件（全セッション・省略なし）`,'',
    '## 機能と正本文書','',
    '| 機能ID | 正本文書 | リリース | 関連タスク（記録上の状態） |','|---|---|---|---|',
    ...report.inventory.features.map(id=>`| ${cell(id)} | ${cell(definitions.get(id) ?? '未確認')} | ${cell(releases.get(id)?.join(', ') || '未割当')} | ${cell(tasks.get(id)?.join(', ') || '未割当')} |`),'',
    '## 対応が必要な項目','',
    ...gaps.map(([key,label])=>`- ${label}: ${cell(report.coverage[key].join(', ') || 'なし')}`),'',
    '## タスク（全セッション）','',
    '| タスク | 記録上の状態 | 設計参照 | 元セッション | 内容 |','|---|---|---|---|---|',
    ...report.tasks.map(t=>`| ${cell(t.id)} | ${cell(t.recordedStatus)} | ${cell(t.designIds.join(', ')||'未関連付け')} | ${cell(t.session)} | ${cell(t.title)} |`),'',
    'タスクの状態は記録値であり、完了証拠の再検証はしていません。機能全体の完了率へ換算しません。','',
    ...report.warnings.map(w=>'- '+cell(w)),''].join('\n');
}
