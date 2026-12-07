// 要件の回答の頁から、手元で動かしている試作の画面へ辿るリンクの記録（requirements prototype set・clear・show）。
// 記録は Git の外の .harness/runtime/prototype-links.json に、画面 ID ごとの URL と記録した時刻を置く。
// 正本（docs/product/requirements/）と表示（表示/）には URL を入れない（版を変えないため。ポートは PC ごとに違う）。
// 許す宛先は手元の試作（loopback）だけ: http か https、host は localhost・127.0.0.1・[::1]、ポートと経路は任意。
// 利用者名とパスワード・クエリ（?）・#・2,048 字を超える物・ほかの scheme は断る。
// 同じ規則で 2 か所が確かめる: この CLI が記録する時と、board が頁へ返す時（readPrototypeLinks。手で書き換えた行は返さず数える）。
// 頁の JS（requirements-answer-board.js）も同じ規則で確かめてから href を付ける。
import { readFile, lstat } from 'node:fs/promises';
import { atomicWrite, pathInside } from './shared.mjs';
import { FORMAT3_DIRECTORY } from './document-shape.mjs';
import { isFormat3Document } from './document-format.mjs';
import { parseRequirementSet, readRequirementSources } from './requirements-model.mjs';

export const PROTOTYPE_LINKS_PATH = '.harness/runtime/prototype-links.json';
export const PROTOTYPE_LINKS_SCHEMA_VERSION = 1;
export const PROTOTYPE_URL_MAX_LENGTH = 2048;
export const PROTOTYPE_HOSTS = Object.freeze(['localhost', '127.0.0.1', '[::1]']);
// 手で大きくされた記録を読み込まない上限。
const RECORD_LIMIT_BYTES = 256 * 1024;
const SCREEN_ID = /^UI-\d+$/;
const SCREEN_PART = '機能と画面';

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * 試作の URL が規則に合うか。合えば null、外れれば理由の文（URL の中身は理由に入れない）。
 * 頁の JS の prototypeUrlProblem と同じ規則。
 * @param {unknown} value
 * @returns {string|null}
 */
export function prototypeUrlProblem(value) {
  if (typeof value !== 'string' || value === '') return 'URL がありません。';
  if (value.length > PROTOTYPE_URL_MAX_LENGTH) return 'URL が 2,048 字を超えています。';
  if (/[\u0000- \u007f\\]/.test(value)) return 'URL に空白・制御文字・\\ があります。';
  if (value.includes('?') || value.includes('#')) return 'URL にクエリ（?）か # があります（合言葉や鍵を URL に載せないため、断ります）。';
  let url;
  try { url = new URL(value); } catch { return 'URL として読めません。'; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'scheme が http・https のどちらでもありません（javascript:・data:・file: などは使えません）。';
  if (url.username !== '' || url.password !== '') return 'URL に利用者名かパスワード（@ の前）があります。';
  if (!PROTOTYPE_HOSTS.includes(url.hostname)) return 'host が手元（localhost・127.0.0.1・[::1]）ではありません。';
  // 書いた文字のまま href にするので、書いた形でも「scheme://host」で始まり、その後がポートか経路か終わりであることを確かめる。
  const head = `${url.protocol}//${url.hostname}`;
  if (value.slice(0, head.length).toLowerCase() !== head) return 'URL は scheme://host（localhost・127.0.0.1・[::1]）の形で書いてください。';
  if (!/^(?::\d{1,5})?(?:\/|$)/.test(value.slice(head.length))) return 'host の後はポート（:番号）か経路（/…）だけにしてください。';
  return null;
}

/**
 * 形 3 の正本の「機能と画面」にある画面（画面 ID → 画面の名前）。
 * @param {{ path: string, text: string }[]} files  readRequirementSources の結果
 * @returns {Map<string, string>}
 */
export function prototypeScreens(files) {
  const model = parseRequirementSet(files);
  const partOf = new Map(model.documents.map(document => [document.path, document.part]));
  const screens = new Map();
  for (const definition of Object.values(model.definitions)) {
    if (definition.kind === 'UI' && partOf.get(definition.document) === SCREEN_PART) screens.set(definition.id, String(definition.name ?? '').trim() || definition.id);
  }
  return screens;
}

/** 案件の形 3 の正本を読む。正本の組が無い（形 2 の案件など）時は理由の文で断る。 */
async function readFormat3Sources(root) {
  const dir = pathInside(root, FORMAT3_DIRECTORY, '要件の正本の組');
  let info = null;
  try { info = await lstat(dir); } catch { /* 下で断る */ }
  const files = info && info.isDirectory() && !info.isSymbolicLink() ? await readRequirementSources(dir) : [];
  if (!files.some(file => isFormat3Document(file.text))) {
    throw new Error(`形 3 の要件の正本の組（${FORMAT3_DIRECTORY} の doc_format: 3 の文書）がありません。requirements prototype は形 3 の案件だけで使えます（形 2 の案件には回答の頁が無いので、試作は会話の Markdown のリンクと画面設計の経路で渡してください）。`);
  }
  return files;
}

/** 記録を読む。無ければ空。読めない・形が違う時は { problem } を付ける（中身は使わない）。 */
async function readRecord(root) {
  const path = pathInside(root, PROTOTYPE_LINKS_PATH, '試作のリンクの記録');
  let text;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return { links: {}, problem: '試作のリンクの記録がファイルではありません。' };
    if (info.size > RECORD_LIMIT_BYTES) return { links: {}, problem: `試作のリンクの記録が大きすぎます（上限 ${RECORD_LIMIT_BYTES} バイト）。` };
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { links: {}, problem: null, missing: true };
    return { links: {}, problem: '試作のリンクの記録を読めません。' };
  }
  let value;
  try { value = JSON.parse(text); } catch { return { links: {}, problem: '試作のリンクの記録を JSON として読めません。' }; }
  if (!isObject(value) || value.schemaVersion !== PROTOTYPE_LINKS_SCHEMA_VERSION || !isObject(value.links)) return { links: {}, problem: '試作のリンクの記録の形が違います。' };
  return { links: value.links, problem: null };
}

/** 記録の 1 行が使えるか。使えれば null、外れれば理由の文。 */
function rowProblem(screen, row, screens) {
  if (!SCREEN_ID.test(screen)) return '画面 ID の形ではありません。';
  if (!screens.has(screen)) return '形 3 の正本の「機能と画面」に無い画面です。';
  if (!isObject(row)) return '行の形が違います。';
  const problem = prototypeUrlProblem(row.url);
  if (problem) return problem;
  if (typeof row.recordedAt !== 'string' || Number.isNaN(Date.parse(row.recordedAt))) return '記録した時刻が読めません。';
  return null;
}

/**
 * 記録を規則で確かめて返す（board の頁と show が使う）。規則に外れる行は links に入れず、excluded に画面 ID（短く切る）と理由を入れる。
 * @param {string} root
 * @param {{ files?: { path: string, text: string }[], screens?: Map<string, string> }} [input]  正本を読み済みなら渡す
 * @returns {Promise<{ links: { screen: string, name: string, url: string, recordedAt: string }[], excluded: { screen: string, reason: string }[], problem: string|null }>}
 */
export async function readPrototypeLinks(root, input = {}) {
  const screens = input.screens ?? prototypeScreens(input.files ?? await readFormat3Sources(root));
  const record = await readRecord(root);
  const links = [], excluded = [];
  for (const [screen, row] of Object.entries(record.links)) {
    const reason = rowProblem(screen, row, screens);
    if (reason) { excluded.push({ screen: String(screen).slice(0, 40), reason }); continue; }
    links.push({ screen, name: screens.get(screen), url: row.url, recordedAt: row.recordedAt });
  }
  const order = id => Number(id.slice(3));
  links.sort((a, b) => order(a.screen) - order(b.screen));
  return { links, excluded, problem: record.problem };
}

function writeRecord(root, links) {
  const sorted = Object.fromEntries(Object.entries(links).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return atomicWrite(pathInside(root, PROTOTYPE_LINKS_PATH, '試作のリンクの記録'), `${JSON.stringify({ schemaVersion: PROTOTYPE_LINKS_SCHEMA_VERSION, links: sorted }, null, 2)}\n`);
}

/**
 * 画面 1 つの試作の URL を記録する（同じ画面は上書き）。形 3 の正本が無い・画面が無い・URL が規則の外なら、記録を変えずに断る。
 * @param {string} root
 * @param {{ screen: unknown, url: unknown, now?: Date }} input
 */
export async function setPrototypeLink(root, { screen, url, now = new Date() }) {
  const screens = prototypeScreens(await readFormat3Sources(root));
  if (typeof screen !== 'string' || !SCREEN_ID.test(screen)) throw new Error('--screen には画面 ID（例 UI-01）を 1 つ指定してください。');
  if (!screens.has(screen)) throw new Error(`画面 ${screen} は形 3 の正本の「機能と画面」にありません。正本にある画面 ID: ${[...screens.keys()].join('、') || '（無し）'}`);
  if (typeof url !== 'string') throw new Error('--url には試作の画面の URL（例 http://localhost:5173/orders）を 1 つ指定してください。');
  const problem = prototypeUrlProblem(url);
  if (problem) throw new Error(`記録しません: ${problem} 許すのは http か https で、host が localhost・127.0.0.1・[::1] の URL だけです（ポートと経路は任意）。`);
  const record = await readRecord(root);
  if (record.problem) throw new Error(`${record.problem} requirements prototype clear で空にしてから記録し直してください。`);
  const recordedAt = now.toISOString();
  await writeRecord(root, { ...record.links, [screen]: { url, recordedAt } });
  return { screen, name: screens.get(screen), url, recordedAt, path: PROTOTYPE_LINKS_PATH };
}

/** 記録を空にする（形 3 の正本が無い案件では断る）。 */
export async function clearPrototypeLinks(root) {
  await readFormat3Sources(root);
  const record = await readRecord(root);
  const cleared = Object.keys(record.links).length;
  await writeRecord(root, {});
  return { cleared, path: PROTOTYPE_LINKS_PATH };
}

/** 記録の中身を規則で確かめて見せる（書かない）。 */
export async function showPrototypeLinks(root) {
  const result = await readPrototypeLinks(root);
  return { path: PROTOTYPE_LINKS_PATH, ...result };
}
