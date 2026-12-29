import { readFile, readdir } from 'node:fs/promises';
import { posix } from 'node:path';
import { atomicWrite, exists, pathInside, withWaitingLock } from './shared.mjs';
import { sessionRecords } from './session-state.mjs';
import { FORMAT3_VIEW_DIRECTORY } from './document-shape.mjs';
import { ID_DOCUMENT_KINDS, idDocumentFileName } from './id-documents.mjs';
import { documentFormat, frontMatterValue } from './document-format.mjs';
import { otherRecordsHighest, parseIdRecordText } from './requirements-id-sources.mjs';

// 製品に1つの文書（最初の依頼で作り、以後は既存を使う）と、機能（依頼）ごとの文書に分ける。
const SHARED = [
  ['architecture', 'architecture', '全体設計', 'ARC'],
  ['data', 'data', 'データ設計', 'DATA'],
  ['environments', 'environments', '環境設計', 'ENV'],
  ['runbooks', 'runbooks', '運用手順', 'OPS'],
];
const FEATURE = [
  ['requirements', 'requirement', '要件定義'],
  // 正解付きの問い。要件定義の一部として同じフォルダーに置き、依頼の承認で固定する。
  ['requirements', 'benchmark', 'ベンチマーク'],
  ['functions', 'functions', '機能設計'],
  ['ui', 'ui', '画面設計'],
  ['interfaces', 'interfaces', '外部インターフェース設計'],
  ['tests', 'tests', 'テスト仕様'],
];
// 形 3 では依頼ごとに作らない役割（ID ごとの設計の文書と要求ごとのテスト仕様に置き換わる）。
const PER_ID_ROLES = new Set(['functions', 'ui', 'interfaces', 'tests']);
// 依頼の記録の設計の参照の形。per-id: 設計の参照を持たず、作業記録の designs: の組で結ぶ（形 3 の新しい依頼）。
export const PER_ID_LAYOUT = 'per-id';
/** 依頼の記録が持つ設計の参照（旧い依頼の designPath、さらに旧い依頼の artifacts.architecturePath）。per-id の依頼は null（全体設計へ後退しない）。 */
export function manifestDesignPath(manifest) {
  if (manifest?.documentLayout === PER_ID_LAYOUT) return null;
  return manifest?.designPath ?? manifest?.artifacts?.architecturePath ?? null;
}
// 外部との境界を持つ種類。これらを含む機能だけ外部インターフェース設計を作る。
const BOUNDARY_WORKLOADS = new Set(['api', 'ingestion', 'model-serving', 'sharing', 'automation', 'agent', 'rag']);
export const needsInterfaces = selectedIds => selectedIds.some(id => BOUNDARY_WORKLOADS.has(id));

async function markdownFiles(root, directory) {
  try { return (await readdir(pathInside(root, directory))).filter(name => /\.md$/i.test(name) && name.toLowerCase() !== 'readme.md').sort(); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

// 全体の索引（work/project.json）での登録。path: null は「対象外」と明示された役割。
async function indexedDocuments(root, role) {
  const indexPath = pathInside(root, 'work/project.json');
  if (!await exists(indexPath)) return { paths: [], omitted: false };
  try {
    const entries = (JSON.parse(await readFile(indexPath, 'utf8')).documents ?? []).filter(document => document?.role === role);
    const paths = entries.map(document => document.path).filter(path => typeof path === 'string');
    return { paths, omitted: entries.length > 0 && paths.length === 0 };
  } catch { return { paths: [], omitted: false }; }
}

// 機能ごとの設計として作業記録・依頼記録に結び付いている文書（旧版で依頼ごとに作った設計書など）。
// これらは製品共通の文書として扱わない。直すと、その機能の承認や証拠が古くなるため。
async function featureBindings(root) {
  const bound = new Set(), legacyFeatures = [];
  const key = path => String(path).replaceAll('\\', '/').toLowerCase();
  for (const session of await sessionRecords(root, { filterProduct: false })) {
    if (typeof session.architecture === 'string' && session.architecture.startsWith('docs/product/')) bound.add(key(session.architecture));
  }
  let entries = [];
  try { entries = await readdir(pathInside(root, 'docs/product/intake'), { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const entry of entries.filter(entry => entry.isDirectory())) {
    let manifest;
    try { manifest = JSON.parse(await readFile(pathInside(root, `docs/product/intake/${entry.name}/intake.json`), 'utf8')); } catch { continue; }
    // per-id の依頼は設計の参照を持たない（artifacts.architecturePath は製品に 1 つの全体設計で、機能の設計ではない）。
    const design = manifestDesignPath(manifest);
    if (typeof design !== 'string') continue;
    bound.add(key(design));
    if (!manifest.designPath && typeof manifest.artifacts?.requirementPath === 'string') {
      legacyFeatures.push({ title: String(manifest.title ?? entry.name), workloads: manifest.workloadSelection?.selectedIds ?? [], requirementPath: manifest.artifacts.requirementPath, designPath: design });
    }
  }
  return { isBound: path => bound.has(key(path)), legacyFeatures };
}

// 既存の製品文書を探す: 正式な名前 → 全体の索引の登録 → フォルダー内の文書（機能に結び付いた文書を除く）。無ければ正式な名前で作る。
// 分割したなどで複数ある時は、新しく作らずにすべてを参照する。
async function sharedDocuments(root, role, label, bindings) {
  const canonical = `docs/product/${role}/${label}.md`;
  if (await exists(pathInside(root, canonical))) return { paths: [canonical], create: false };
  const indexed = await indexedDocuments(root, role);
  if (indexed.omitted) return { paths: [], create: false, omitted: true };
  const present = [];
  for (const path of indexed.paths) { try { if (await exists(pathInside(root, path))) present.push(path); } catch { /* 索引の不正なpathは使わない */ } }
  const featureDocs = [];
  const shared = paths => paths.filter(path => bindings.isBound(path) ? (featureDocs.push(path), false) : true);
  const indexedShared = shared(present);
  if (indexedShared.length) return { paths: indexedShared, create: false };
  const files = shared((await markdownFiles(root, `docs/product/${role}`)).map(name => `docs/product/${role}/${name}`));
  if (files.length) return { paths: files, create: false };
  return { paths: [canonical], create: true, featureDocs: [...new Set(featureDocs)] };
}

// 形 3（段 2・3 の依頼）の要件の正本の組。docs/product/requirements/ の直下に製品に 1 組だけ置く。
// 共有の正本は無ければ雛形（harness/templates/requirements-v3/）から作り、あれば上書きしない。依頼ごとに作るのは、まとまりの文書（10-<機能名>.md）だけ。
// 変更の記録（変更/NNNN-題.md）と表示（表示/）は作成時には作らない。
export const REQUIREMENTS_DIRECTORY = 'docs/product/requirements';
export const ID_RECORD_PATH = `${REQUIREMENTS_DIRECTORY}/番号の記録.json`;
// 目的と範囲の文書（front matter の part: 製品）。新しく作る時の名前と、前の版までに作った案件に残る名前。
// 読む側は名前でなく part で選ぶ。今ある文書は改名しない（承認の受領証の行の指紋に文書の名前が入るため）。
export const PRODUCT_DOCUMENT_NAME = '00-目的と範囲.md';
export const LEGACY_PRODUCT_DOCUMENT_NAME = '00-製品.md';
const PRODUCT_TEMPLATE = 'product';
const REQUIREMENTS_SET = Object.freeze([
  [PRODUCT_DOCUMENT_NAME, PRODUCT_TEMPLATE],
  ['01-回答の記録.md', 'answers'],
  ['02-全体に関わること.md', 'overall'],
  ['20-業務フロー.md', 'business-flow'],
  ['21-機能と画面.md', 'functions-screens'],
  ['22-データ.md', 'data'],
  ['23-用語.md', 'glossary'],
  ['24-確かめる例.md', 'examples'],
  ['30-未決.md', 'open-issues'],
]);
export const REQUIREMENTS_SET_FILES = Object.freeze(REQUIREMENTS_SET.map(([file]) => `${REQUIREMENTS_DIRECTORY}/${file}`));
// 共有の正本と雛形の名前の組（requirementsSetDocuments の layout.requirementsSet と同じ形）。
export const REQUIREMENTS_SET_TEMPLATES = Object.freeze(REQUIREMENTS_SET.map(([file, template]) => Object.freeze({ path: `${REQUIREMENTS_DIRECTORY}/${file}`, template })));
// 目的と範囲の文書の名前として使われる（使われた）パス。どちらも共有の正本で、まとまりの文書ではない。
export const PRODUCT_DOCUMENT_PATHS = Object.freeze([`${REQUIREMENTS_DIRECTORY}/${PRODUCT_DOCUMENT_NAME}`, `${REQUIREMENTS_DIRECTORY}/${LEGACY_PRODUCT_DOCUMENT_NAME}`]);
/**
 * この案件の目的と範囲の文書のパス（案件の根から）。作る・書き換える・案内する所は、名前を決めつけずにこれを使う。
 * 1. 組のフォルダーの直下の形 3 の文書のうち、part: 製品 の物（複数ある時はパスの順で先。モデルが使う物と同じ）。
 * 2. part を読める物が無い時（front matter が壊れている・読めない）は、前の名前のファイル、新しい名前のファイルの順に、ある物
 *    （もう 1 本作らないため）。
 * 3. どれも無い時（フォルダーが無い時を含む）は、新しい名前。
 * フォルダーを読めない時（フォルダーの場所にファイルがあるなど）は、名前を決めずに止める（黙って新しい文書を作らない）。
 */
// モデル（requirements-model.mjs の compareCodePoints）と同じ並び。
const compareCodePoints = (a, b) => {
  const left = [...a], right = [...b];
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const difference = left[index].codePointAt(0) - right[index].codePointAt(0);
    if (difference) return difference;
  }
  return left.length - right.length;
};
export async function productDocumentPath(root) {
  const [fresh, legacy] = PRODUCT_DOCUMENT_PATHS;
  let entries;
  try { entries = await readdir(pathInside(root, REQUIREMENTS_DIRECTORY), { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return fresh;
    throw new Error(`${REQUIREMENTS_DIRECTORY} を読めないため、目的と範囲の文書の場所を決められません（${error.message}）。`);
  }
  const names = entries.filter(entry => entry.isFile() && /\.md$/i.test(entry.name)).map(entry => entry.name).sort(compareCodePoints);
  for (const name of names) {
    let text;
    try { text = await readFile(pathInside(root, `${REQUIREMENTS_DIRECTORY}/${name}`), 'utf8'); } catch { continue; }
    if (documentFormat(text) === 3 && frontMatterValue(text, 'part') === '製品') return `${REQUIREMENTS_DIRECTORY}/${name}`;
  }
  // 名前だけで確かめる（中身を読めない物・リンク・フォルダーでも「ある」と見て、同じ役割の文書をもう 1 本作らない）。
  const present = new Set(entries.map(entry => entry.name));
  if (present.has(LEGACY_PRODUCT_DOCUMENT_NAME)) return legacy;
  return fresh;
}
export const unitDocumentPath = name => `${REQUIREMENTS_DIRECTORY}/10-${name}.md`;

export async function productDocumentLayout(root, name, { ui, interfaces, format = 2 }) {
  const artifacts = {}, roles = {}, created = [], shared = {};
  const bindings = await featureBindings(root);
  for (const [role, key, label] of FEATURE) {
    if ((role === 'ui' && !ui) || (role === 'interfaces' && !interfaces)) continue;
    // 形 3 では依頼ごとの設計書（機能設計・画面設計・外部インターフェース設計・テスト仕様）を作らない。
    // 設計の文書は要件の承認の後に ID ごとに作る（design new・testspec draft --id）。
    if (format === 3 && PER_ID_ROLES.has(role)) continue;
    // 形 3 では要件の文書を、まとまりの文書に置き換える。
    artifacts[`${key}Path`] = format === 3 && key === 'requirement' ? unitDocumentPath(name) : `docs/product/${role}/${name}-${label}.md`;
    // 全体の索引（work/project.json）の役割に tests はまだ無いため、documentRoles には載せない（既存案件の索引の検査を止めない）。
    // ベンチマークも載せない（役割 requirements は要件定義のまま。上書きしない）。
    if (role !== 'tests' && key !== 'benchmark') roles[role] = artifacts[`${key}Path`];
    created.push(key);
  }
  for (const [role, key, label] of SHARED) {
    const found = await sharedDocuments(root, role, label, bindings);
    shared[role] = found;
    if (found.paths.length === 1) artifacts[`${key}Path`] = roles[role] = found.paths[0];
    if (found.create) created.push(key);
  }
  artifacts.planPath = roles.plans = `work/plans/${name}-実行計画.md`;
  // 複数あって1つに決められない共有文書。人が読む案内と、あとで1つにまとめるかの判断に使う。
  const candidates = Object.fromEntries(Object.entries(shared).filter(([, found]) => found.paths.length > 1).map(([role, found]) => [role, found.paths]));
  const omitted = Object.entries(shared).filter(([, found]) => found.omitted).map(([role]) => role);
  // 新しく作る全体設計の「機能の一覧」に載せる、旧版の機能（その機能の設計書へリンクする）。
  const legacyFeatures = created.includes('architecture') ? bindings.legacyFeatures : [];
  const featureDocs = Object.fromEntries(Object.entries(shared).filter(([, found]) => found.featureDocs?.length).map(([role, found]) => [role, found.featureDocs]));
  const layout = { artifacts, roles, created, shared, candidates, omitted, legacyFeatures, featureDocs };
  if (format === 3) {
    layout.format = 3;
    layout.requirementsSet = [];
    for (const [file, template] of REQUIREMENTS_SET) {
      // 目的と範囲の文書は、今ある物（前の名前の物を含む）があれば作らない。
      const path = template === PRODUCT_TEMPLATE ? await productDocumentPath(root) : `${REQUIREMENTS_DIRECTORY}/${file}`;
      if (!await exists(pathInside(root, path))) layout.requirementsSet.push({ path, template });
    }
  }
  return layout;
}

// IDは製品内の連番（REQ-01、AC-03、FN-02 …）。既存の文書に書かれた番号（目印の行・表・本文）をすべて読み、
// 最大の次の番号を割り当てる。番号が飛ぶことはあっても、重なることはない。
// 形 3 の種類（目標 G・業務の決まり BR・非機能 NF・例 EX・未決 ISS・問い Q）も同じ規則で数える。
const ID_PREFIXES = ['REQ', 'AC', 'FN', 'TC', 'UI', 'RP', 'BT', 'IF', 'DATA', 'ARC', 'ENV', 'OPS', 'PLAN', 'G', 'BR', 'NF', 'EX', 'ISS', 'Q'];
const ID_PATTERN = new RegExp(`\\b(${ID_PREFIXES.join('|')})-(\\d+)\\b`, 'g');
// 問い Q は、依頼の記録の固定の質問（Q-00〜）や種類ごとの質問（harness/workloads.json。今は Q-160 まで）と同じ名前の空間。
// 正本の問いとして配る番号は、この下限より大きい番号だけにする（Q-501 から）。固定の質問はこの下限より小さい番号に置く。
export const QUESTION_ID_FLOOR = 500;
// AI が正本に行を足す時に `requirements id` で採番できる種類（帳票 RP・処理 BT・連携 IF は 21 の画面の表の行）。
export const REQUIREMENT_ID_KINDS = Object.freeze(['G', 'REQ', 'BR', 'NF', 'FN', 'UI', 'RP', 'BT', 'IF', 'DATA', 'EX', 'ISS', 'Q', 'AC']);
export const ID_RECORD_LIMIT = 1_000_000;

// 採番の記録（種類ごとの配った最大の番号）。消した最大の番号を採り直さないために、正本の組がある時だけ持つ。
// 読めない・形の違う記録は、番号が重なるおそれがあるため黙って無視せずに止める。
async function readIdRecord(root) {
  const path = pathInside(root, ID_RECORD_PATH);
  if (!await exists(path)) return null;
  // 2 つの枝を合わせた後の形（同じ種類が 2 行・合わせた時の印）は、種類ごとの大きい方で読む（requirements-id-sources.mjs）。
  const record = parseIdRecordText(await readFile(path, 'utf8'));
  if (record.error === 'unreadable') throw new Error(`${ID_RECORD_PATH} を読めないため、ID を安全に割り当てられません（${record.message}）。記録を直してください。`);
  if (record.error) throw new Error(`${ID_RECORD_PATH} の形が違うため、ID を安全に割り当てられません（schemaVersion: 1 と、種類ごとの最大の番号 highest が要る）。`);
  return { ...record.highest };
}
async function writeIdRecord(root, highest) {
  const sorted = Object.fromEntries(Object.keys(highest).sort().map(prefix => [prefix, highest[prefix]]));
  await atomicWrite(pathInside(root, ID_RECORD_PATH), `${JSON.stringify({ schemaVersion: 1, highest: sorted }, null, 2)}\n`);
}
const TREE_LIMIT = { depth: 24, files: 20000 };
async function markdownTree(root, directory, found = [], depth = 0) {
  // 読み飛ばすと番号が重なるおそれがあるため、上限を超えたら黙って続けずに止める。
  if (depth > TREE_LIMIT.depth || found.length > TREE_LIMIT.files) throw new Error(`${directory} の階層または文書の数が多すぎるため、IDを安全に割り当てられません。文書の置き場所を整理してください。`);
  let entries;
  try { entries = await readdir(pathInside(root, directory), { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return found; throw error; }
  for (const entry of entries) {
    // リンク（symlink・junction）は外部を指すことがあるため読まない。
    if (entry.isSymbolicLink()) continue;
    const path = `${directory}/${entry.name}`;
    // 形 3 の表示（道具が正本から作る物）は数えない。表示に出る語で番号が繰り上がらないため。
    if (entry.isDirectory()) { if (!(directory === 'docs/product' && entry.name === 'intake') && entry.name !== 'node_modules' && path !== FORMAT3_VIEW_DIRECTORY) await markdownTree(root, path, found, depth + 1); }
    else if (entry.isFile() && /\.md$/i.test(entry.name)) found.push(path);
  }
  return found;
}
// 次の番号は「今の文書の走査の最大」と「採番の記録の種類ごとの最大」の大きい方 + 1。
// 記録を書くのは、記録が既にある時か createRecord（正本の組を今作る時）だけ（形 2 だけの案件にはファイルを増やさない）。
// 呼ぶ側が直列化する（依頼の作成と requirements id は同じロックの中で呼ぶ）。
// peek: 次に配る番号を数えるだけで、記録を書かない（requirements fill が、書く前のメモリの点検に使う）。
// othersTimeoutMs: ほかの枝と作業場所を読む時間の上限（試験が時間切れを起こすための差し込み口。既定は読む側の上限）。
export async function allocateIds(root, needs, { createRecord = false, peek = false, othersTimeoutMs } = {}) {
  const highest = {};
  for (const path of [...await markdownTree(root, 'docs/product'), ...await markdownTree(root, 'work/plans')]) {
    const text = await readFile(pathInside(root, path), 'utf8');
    for (const match of text.matchAll(ID_PATTERN)) highest[match[1]] = Math.max(highest[match[1]] ?? 0, Number(match[2]));
  }
  const recorded = await readIdRecord(root);
  for (const [prefix, value] of Object.entries(recorded ?? {})) highest[prefix] = Math.max(highest[prefix] ?? 0, value);
  // 番号の記録を持つ案件だけ: 手元の枝・取得済みの相手の枝・ほかの作業場所の番号の記録も読み、採る種類はその最大の次から配る
  // （別の枝で同じ番号を配らないため。ネットワークには出ない。読めない時は今のとおりに採り、読めなかった事を 1 行で言う）。
  if (recorded || createRecord) {
    const others = otherRecordsHighest(root, othersTimeoutMs === undefined ? {} : { timeoutMs: othersTimeoutMs });
    const raised = [];
    for (const [prefix, count] of Object.entries(needs)) {
      if (!(count > 0) || !((others.highest[prefix] ?? 0) > (highest[prefix] ?? 0))) continue;
      highest[prefix] = others.highest[prefix];
      if (!(prefix === 'Q' && others.highest[prefix] <= QUESTION_ID_FLOOR)) raised.push(prefix);
    }
    if (!peek) {
      const label = (prefix, number) => `${prefix}-${String(number).padStart(2, '0')}`;
      if (raised.length) console.error(`ほかの枝か作業場所で ${raised.map(prefix => label(prefix, highest[prefix])).join('・')} まで使われているので、その次の番号から採りました。`);
      if (others.ignored?.length) console.error(`ほかの枝か作業場所の番号の記録に、上限（${ID_RECORD_LIMIT}）以上の番号（${others.ignored.join('・')}）があるので、その値は採りませんでした。その枝の番号の記録を確かめてください。`);
      if (others.unread) console.error(`ほかの枝と作業場所の番号の記録を読めなかったので（${others.unread}）、この作業場所の番号だけで採りました。合わせる時に番号が重なっていれば npm run harness:check が知らせます。`);
    }
  }
  const base = prefix => prefix === 'Q' ? Math.max(highest.Q ?? 0, QUESTION_ID_FLOOR) : (highest[prefix] ?? 0);
  // 番号の記録を持つ案件だけ: 上限を超える番号は配らない（記録に書くと、次から記録を読めなくなる）。
  const over = !(recorded || createRecord) ? [] : Object.entries(needs).filter(([prefix, count]) => count > 0 && base(prefix) + count > ID_RECORD_LIMIT).map(([prefix]) => prefix);
  if (over.length) throw new Error(`番号の上限（${ID_RECORD_LIMIT}）を超えるため、${over.join('・')} の番号を配れません。文書か番号の記録に異常に大きい番号が無いか確かめてください。`);
  const ids = Object.fromEntries(Object.entries(needs).map(([prefix, count]) => [prefix,
    Array.from({ length: count }, (_, index) => `${prefix}-${String(base(prefix) + index + 1).padStart(2, '0')}`)]));
  if ((recorded || createRecord) && !peek) {
    const next = { ...highest };
    for (const [prefix, count] of Object.entries(needs)) if (count > 0) next[prefix] = base(prefix) + count;
    await writeIdRecord(root, next);
  }
  return ids;
}

// AI が正本に行を足す時の採番（`requirements id --kind 種類 [--count N]`）。依頼の作成と同じロックで直列にし、配った番号を記録に書く。
// 正本の組（採番の記録）が無い案件では断る（形 2 の案件の ID は依頼の作成が配る）。
export async function allocateRequirementIds(root, { kind, count = 1, kinds } = {}) {
  // --kinds G=1,BR=2,…: 複数の種類を 1 回で採る。返り値は { ids: { 種類: [番号…] }, record }。
  let needs = null;
  if (kinds !== undefined) {
    if (kind !== undefined) throw new Error('requirements id の --kinds は --kind・--count と一緒に指定できません。');
    const form = `requirements id の --kinds は「種類=数」をカンマで区切って指定してください（例: --kinds G=1,BR=2,FN=3。種類は ${REQUIREMENT_ID_KINDS.join('・')}、数は 1〜50、同じ種類は 1 回）。`;
    if (typeof kinds !== 'string' || !kinds.trim()) throw new Error(form);
    needs = {};
    for (const part of kinds.split(',')) {
      const match = /^\s*([A-Z]+)\s*=\s*(\d+)\s*$/.exec(part);
      if (!match || !REQUIREMENT_ID_KINDS.includes(match[1]) || Object.hasOwn(needs, match[1])) throw new Error(form);
      const number = Number(match[2]);
      if (!Number.isSafeInteger(number) || number < 1 || number > 50) throw new Error(form);
      needs[match[1]] = number;
    }
  }
  if (needs) {
    const missingSet = async () => {
      if (!await exists(pathInside(root, ID_RECORD_PATH))) throw new Error(`要件の正本の組（${ID_RECORD_PATH}）がありません。requirements id は形 3 の正本の組がある案件だけで使えます（作るには intake create に --tier 2 か --tier 3 を付けます）。`);
    };
    await missingSet();
    return withWaitingLock(pathInside(root, 'docs/product/intake/.create'), async () => {
      await missingSet();
      return { ids: await allocateIds(root, needs), record: ID_RECORD_PATH };
    }, { label: '依頼の作成' });
  }
  if (typeof kind !== 'string' || !REQUIREMENT_ID_KINDS.includes(kind)) throw new Error(`requirements id の --kind は ${REQUIREMENT_ID_KINDS.join('・')} のどれか 1 つを指定してください。`);
  const number = typeof count === 'number' ? count : /^\d+$/.test(String(count)) ? Number(count) : NaN;
  if (!Number.isSafeInteger(number) || number < 1 || number > 50) throw new Error('requirements id の --count は 1〜50 の整数にしてください。');
  const missing = async () => {
    if (!await exists(pathInside(root, ID_RECORD_PATH))) throw new Error(`要件の正本の組（${ID_RECORD_PATH}）がありません。requirements id は形 3 の正本の組がある案件だけで使えます（作るには intake create に --tier 2 か --tier 3 を付けます）。`);
  };
  await missing(); // ロックの前にも確かめる（正本の組の無い案件にロックのフォルダーを作らない）。
  return withWaitingLock(pathInside(root, 'docs/product/intake/.create'), async () => {
    await missing();
    const ids = await allocateIds(root, { [kind]: number });
    return { kind, ids: ids[kind], record: ID_RECORD_PATH };
  }, { label: '依頼の作成' });
}

// 人が読む説明。IDと元のカタログの手がかりは intake.json に残す。
const NOTES = {
  'rich-app': 'AppKitの画面とサーバーを分ける。業務データにつなぐ前に、架空のデータで動く試作を確認する。',
  api: 'Apps HTTP / Model Serving / platform API clientを選び分ける。Appsは /api/、OAuth、CAN USEを確認する。',
  analysis: '読み取り中心の探索分析。問い・仮説・再現条件とwarehouse/Connectを明示する。',
  'data-pipeline': 'Lakeflow Jobs/PipelinesとDeltaの分析用処理。アプリのトランザクション更新とは分ける。',
  ingestion: 'connector/CDC/Zerobusの取り込み。利用可能性、schema変更、再送・offset・回復を確認する。',
  lakebase: 'LakebaseのPostgreSQLトランザクション。制約・競合・冪等性・OAuth更新・移行を検証する。',
  genie: 'Genieによる管理された自然言語分析。代表/曖昧/拒否質問と権限を評価する。',
  dashboard: 'AI/BI Dashboardは明示選択時だけ。独自の分析画面はAppKitで作る。指標一致と閲覧権限を確認する。',
  'metric-view': 'Unity Catalog metric viewでSQL・Genie・Appsの指標定義を共有し、MEASUREの一致を検証する。',
  ml: 'Classical ML（機械学習）の学習・評価・登録。GenAIの採点と分離し、データ漏洩・分割・MLflowの来歴を確認する。',
  'model-serving': '管理された推論endpoint。Apps HTTPとは分け、入出力、失敗、権限、遅延、段階公開を検証する。',
  rag: '検索/indexと生成を分離し、出典・検索品質・鮮度・ACL・prompt injectionへの耐性を評価する。',
  agent: 'agentのtool権限・実行主体・MCP境界・費用上限を明示し、拒否とtraceを検証する。自動更新権限は推定しない。',
  governance: 'まず読み取りの資産調査。grant、masking、owner変更には承認。別の実行主体で拒否を確認する。',
  sharing: '共有/federationは外部データ境界。受取先・失効・検索範囲・費用を検証する。',
  automation: 'workspace/account APIと実行主体を区別。明示profile/targetと最小権限で差分を確認する。',
};
export const documentedWorkloads = Object.keys(NOTES);

async function template(name, values) {
  // Templates ship beside this installed module; caller data is never a template path.
  const source = await readFile(new URL('../../harness/templates/' + name + '.md', import.meta.url), 'utf8');
  return source.replace(/\{\{([a-zA-Z0-9]+)\}\}/g, (_, key) => {
    if (!Object.hasOwn(values, key)) throw new Error('Unknown document template key: ' + key);
    return values[key]; // One pass: user text is data, never recursively expanded.
  });
}
const link = (from, to, label) => `[${label}](${posix.relative(posix.dirname(from), to)})`;
const stem = path => path.split('/').pop().replace(/\.md$/, '');
const cell = text => String(text).replaceAll('|', '\\|');

// 共有文書への案内。複数ある時はすべてを示し、まとめるかは設計の見直しで決めると書く。
function sharedLinks(from, layout, role, label) {
  const found = layout.shared[role];
  if (!found || found.omitted) return `- ${label}: 対象外（全体の索引で対象外とされています）`;
  const links = found.paths.map(path => link(from, path, stem(path))).join('、');
  return `- ${label}: ${links}${found.paths.length > 1 ? '（複数あります。1つにまとめるかは設計の見直しで決めます）' : ''}`;
}

// 今回作る文書だけを返す。既存の製品文書は変更しない。
export async function productDocuments(manifest, layout, { name, product, ids }) {
  const tick = String.fromCharCode(96), paths = layout.artifacts, created = new Set(layout.created);
  const [reqId] = ids.REQ, [ac1, ac2] = ids.AC, [fnId] = ids.FN, [planId] = ids.PLAN;
  const workloads = manifest.workloadSelection.workloads.map(w => '- **' + w.id + '**: ' + (NOTES[w.id] || '未確定。対象機能と入出力の確認が必要。')).join('\n') || '- 未確定。Q-00を解決してから実装方式を選ぶ。';
  const screenId = ids.UI?.[0] ?? 'UI-01';
  const uiDesign = [
    '| 画面ID | 画面名・目的 | 利用者・機能ID | 表示/入力項目ID | 操作・遷移先 | 状態・権限 |',
    '|---|---|---|---|---|---|',
    `| ${screenId} | 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |`,
    '',
    '| 遷移元→遷移先 | 操作・条件 | 引き継ぐデータ | 戻る/取消・未保存・拒否 |',
    '|---|---|---|---|',
    '| 未確定 | 未確定 | 未確定 | 未確定 |',
    '',
    '画面は Databricks Apps 上で、実際の AppKit の部品・スタイル・版で作ります。各画面の状態（通常・読み込み中・空・エラー・権限なし・一部のデータのみ）と、入力の必須・検証・メッセージをこの表に書きます。',
  ].join('\n');
  // 画面遷移図（Mermaid）。画面一覧の表と同じ画面IDから作る（表が正本）。ノード名は ID の「-」を「_」にし、表示に画面IDを出す。
  const fence = tick.repeat(3);
  const uiFlow = [
    fence + 'mermaid',
    'flowchart LR',
    `  start([開始]) --> ${screenId.replaceAll('-', '_')}["${screenId} 未確定"]`,
    fence,
  ].join('\n');
  // 機能の文書どうしと、製品に1つの文書への案内（文書ごとに相対リンクを作る）。
  const relatedFrom = (from, own) => [
    ...[['要件定義', paths.requirementPath], ['ベンチマーク', paths.benchmarkPath], ['機能設計', paths.functionsPath], ['画面設計', paths.uiPath], ['外部インターフェース設計', paths.interfacesPath], ['テスト仕様', paths.testsPath]]
      .filter(([, path]) => path && path !== own).map(([label, path]) => `- ${label}: ${link(from, path, stem(path))}`),
    sharedLinks(from, layout, 'architecture', '全体設計'), sharedLinks(from, layout, 'data', 'データ設計'),
    sharedLinks(from, layout, 'environments', '環境設計'), sharedLinks(from, layout, 'runbooks', '運用手順'),
    `- 実行計画: ${link(from, paths.planPath, stem(paths.planPath))}`,
  ].join('\n');
  const architecture = paths.architecturePath ?? 'docs/product/architecture/全体設計.md';
  const values = {
    id: manifest.id, title: manifest.title, product, created: manifest.createdAt, updated: manifest.updatedAt,
    // 変更の履歴の初版の行の日付（YYYY-MM-DD）。
    createdDate: String(manifest.createdAt).slice(0, 10),
    intake: 'docs/product/intake/' + manifest.id + '/intake.json', summary: manifest.summary,
    requirement: paths.requirementPath, name, reqId, ac1, ac2, fnId, planId,
    tcId: ids.TC?.[0] ?? '', uiId: ids.UI?.[0] ?? '', ifId: ids.IF?.[0] ?? '', arcId: ids.ARC?.[0] ?? '', dataId: ids.DATA?.[0] ?? '', envId: ids.ENV?.[0] ?? '', opsId: ids.OPS?.[0] ?? '',
    // 資料の内容の同一性（hash）はintake.jsonに残し、人が読む文書には出さない。
    sources: manifest.sources.map(s => '- ' + tick + s.path + tick + '（添付資料。内容は確認中）').join('\n') || '- 添付資料なし。現時点の根拠は上記の依頼のみ。',
    workloads,
    // 「Q-01 分類」の形は、受入条件の読み取り（acceptance.mjs）が確認事項の行として見分けるための書式。変えない。
    questions: manifest.questions.map(q => '- [ ] **' + q.id + ' ' + q.category + '** — [' + (q.resolutionOwner === 'human-decision' ? '業務の判断' : 'AIが調査') + '] ' + q.question).join('\n'),
    ui: manifest.capabilities.ui
      ? '画面があります。業務データにつなぐ前に、実際の部品と架空データで動く画面を作って確認し、正式な承認（ui-mock）を得ます。'
      : '画面は適用外（現在の選択に画面はありません）。APIや分析の入出力で確認します。画面を追加する場合は、要件と承認の範囲を見直します。',
    uiDesign, uiFlow,
    // データ設計の ER図の実体の名前（データIDの「-」を「_」に置き換える）。
    dataEntity: (ids.DATA?.[0] ?? 'DATA-01').replaceAll('-', '_'),
    verification: '機能ごとの主なリスクを洗い出し、正常・拒否・回復を確かめます。実環境での確認は、承認された開発環境で別に行います。',
    // 参照する公式skillの一覧はエージェント向けのため、依頼記録（intake.json）にだけ残す。
    boundaries: workloads,
    related: relatedFrom(paths.requirementPath, paths.requirementPath),
    designRelated: paths.functionsPath ? relatedFrom(paths.functionsPath, paths.functionsPath) : '',
    testsRelated: paths.testsPath ? relatedFrom(paths.testsPath, paths.testsPath) : '',
    benchmarkRelated: paths.benchmarkPath ? relatedFrom(paths.benchmarkPath, paths.benchmarkPath) : '',
    productDocs: [sharedLinks(architecture, layout, 'data', 'データ設計'), sharedLinks(architecture, layout, 'environments', '環境設計'), sharedLinks(architecture, layout, 'runbooks', '運用手順')].join('\n'),
    featureRow: [
      // 旧版の機能は、その機能の設計書（変更しない）へリンクする。
      ...(layout.legacyFeatures ?? []).map(feature => `| ${cell(feature.title)} | ${feature.workloads.join('、') || '未確定'} | ${link(architecture, feature.requirementPath, stem(feature.requirementPath))} | ${link(architecture, feature.designPath, stem(feature.designPath))}（旧版の設計書） |`),
      `| ${cell(manifest.title)} | ${manifest.workloadSelection.selectedIds.join('、') || '未確定'} | ${link(architecture, paths.requirementPath, stem(paths.requirementPath))} | ${paths.functionsPath ? link(architecture, paths.functionsPath, stem(paths.functionsPath)) : '未作成'} |`,
    ].join('\n'),
  };
  const documents = {};
  // 形 3 の要件はまとまりの文書の雛形から作る（受入条件の 1 行に要求の ID を書く）。
  for (const [, key] of [...FEATURE, ...SHARED]) if (created.has(key)) documents[key] = await template(layout.format === 3 && key === 'requirement' ? 'requirements-v3/unit' : `product-${key}`, values);
  return documents;
}

// 形 3 の共有の正本のうち、まだ無い物の中身（path → 文）。既にある正本は返さない（上書きしない）。
export async function requirementsSetDocuments(manifest, layout, { product }) {
  const values = { product, created: manifest.createdAt, updated: manifest.updatedAt };
  const documents = {};
  for (const { path, template: name } of layout.requirementsSet ?? []) documents[path] = await template(`requirements-v3/${name}`, values);
  return documents;
}

// ---- 要求の 1 件 1 文書（要求/REQ-NN-<題>.md） ----
const REQUIREMENT_SET_DIRECTORY = 'docs/product/requirements';
// 要求の文書の題（# 見出し）に使う 1 行（改行・表の区切り・front matter を壊す文字を詰め、長さを抑える）。
const requirementTitle = text => [...String(text ?? '').replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, 80).join('');
// front matter の 1 行に置く値（改行を詰める）。
const frontMatterLine = text => String(text ?? '').replace(/[\r\n]+/g, ' ').trim();

/**
 * 要求の文書の中身とパス（書かない）。unit はまとまりの題、title は要求の文、summary は説明の節の文。
 * 種類の決まり（ID_DOCUMENT_KINDS）を引数で替えれば、ほかの 1 件 1 文書（FN など）も同じ形で作れる。
 */
export async function idDocument({ spec = ID_DOCUMENT_KINDS.REQ, id, acId, unit, title, summary, created, updated }) {
  const name = requirementTitle(title);
  if (!name) throw new Error(`${spec.part}の文書の題が空です。`);
  const content = await template(`requirements-v3/${spec.template.replace(/\.md$/, '')}`, {
    reqId: id, acId, unit: frontMatterLine(unit), title: name, summary: String(summary ?? '').trim() || name, created, updated,
  });
  return { path: `${REQUIREMENT_SET_DIRECTORY}/${spec.directory}/${idDocumentFileName(spec, id, name)}`, text: content, id, acId };
}

// intake create（段 2・3）の最初の要求の文書。依頼の要約から 1 件作る（形 2 の依頼は null）。番号は依頼の作成が配った REQ と AC。
export async function firstRequirementDocument(manifest, layout, ids) {
  if (layout.format !== 3) return null;
  const summary = String(manifest.summary ?? '').trim();
  return idDocument({ id: ids.REQ[0], acId: ids.AC[0], unit: manifest.title, title: summary.split(/[。\n]/)[0] || manifest.title, summary, created: manifest.createdAt, updated: manifest.updatedAt });
}

// requirements new: まとまり（題）の文書があることを確かめ、REQ と AC を採番の記録で採り、要求の文書を作る。既にあるファイルは上書きしない。
export async function createRequirementDocument(root, { unit, title } = {}) {
  if (typeof unit !== 'string' || !unit.trim()) throw new Error('requirements new には --unit <まとまり> を指定してください。');
  if (typeof title !== 'string' || !requirementTitle(title)) throw new Error('requirements new には --title "<要求の文>" を指定してください。');
  // 骨子の合意の無い依頼のまとまりでは作らない（要件の文書は、骨子の合意の後に intake expand が作ってから足す）。
  const { beforeBriefNextStep, intakeBeforeBriefForUnit } = await import('./intake-brief.mjs');
  const beforeBrief = await intakeBeforeBriefForUnit(root, unit);
  if (beforeBrief) {
    throw new Error([`requirements new を実行できません: まとまり「${unit.trim()}」は、骨子の合意の前の依頼（${beforeBrief.id}「${beforeBrief.title}」）のまとまりです。要求の文書は、骨子の合意と展開（intake expand）の後に作ります。文書は作っていません。`,
      `次の手: ${beforeBriefNextStep(beforeBrief)}`].join('\n'));
  }
  let entries;
  try { entries = await readdir(pathInside(root, REQUIREMENT_SET_DIRECTORY), { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') entries = []; else throw error; }
  const units = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
    const text = await readFile(pathInside(root, `${REQUIREMENT_SET_DIRECTORY}/${entry.name}`), 'utf8');
    if (documentFormat(text) !== 3 || frontMatterValue(text, 'part') !== 'まとまり') continue;
    const heading = /^#[ \t]+(.+?)[ \t]*$/m.exec(text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, ''))?.[1]?.trim();
    if (heading) units.push(heading);
  }
  if (!units.includes(unit.trim())) throw new Error(`まとまり「${unit}」の文書（part: まとまり、題: ${unit}）がありません。ある物: ${units.join('、') || 'なし'}`);
  const [id] = (await allocateRequirementIds(root, { kind: 'REQ' })).ids;
  const [acId] = (await allocateRequirementIds(root, { kind: 'AC' })).ids;
  const now = new Date().toISOString();
  const document = await idDocument({ id, acId, unit: unit.trim(), title, summary: title, created: now, updated: now });
  if (await exists(pathInside(root, document.path))) throw new Error(`同じ名前の文書が既にあるため、上書きせずに止めました: ${document.path}`);
  await atomicWrite(pathInside(root, document.path), document.text);
  return { id, acceptance: acId, path: document.path, unit: unit.trim() };
}
