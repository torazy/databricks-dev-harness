// 番号の重なりを見つける（2 人が別の枝で要求を足すと、同じ番号の別の要求が、合わせた時の衝突なしで両方入る）。
// - 見るのは「同じ番号の定義が 2 か所以上」と「番号の記録に残った、合わせた時の印」の 2 つだけ。点検の全部（requirements check）は走らせない
//   （作りかけの案件を、別の理由で落とさないため）。
// - 番号の記録（docs/product/requirements/番号の記録.json）の無い案件（形 2 だけの案件・要件の組が無い案件・ハーネス本体）では、
//   何も読まずに空を返す。
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseRequirementSet, readRequirementSources } from './requirements-model.mjs';
import { ID_RECORD_RELATIVE_PATH, idRecordHasMergeMarkers } from './requirements-id-sources.mjs';

export const REQUIREMENT_SET_PATH = 'docs/product/requirements';
export const RENUMBER_COMMAND = 'node tools/harness.mjs requirements renumber';

/**
 * 今の組の番号の重なりと、番号の記録の印。
 * @returns {Promise<{ present: boolean, duplicates: { id: string, places: { document: string, line: number }[] }[], recordMarkers: boolean,
 *   sources?: { path: string, text: string }[], model?: object }>}
 *   present: 番号の記録がある（形 3 の正本の組がある案件）。places の document は案件の根からのパス。
 */
export async function readDuplicateIds(root) {
  if (!existsSync(join(root, ID_RECORD_RELATIVE_PATH))) return { present: false, duplicates: [], recordMarkers: false };
  const recordMarkers = idRecordHasMergeMarkers(await readFile(join(root, ID_RECORD_RELATIVE_PATH), 'utf8'));
  const sources = await readRequirementSources(join(root, REQUIREMENT_SET_PATH));
  const model = parseRequirementSet(sources);
  const duplicates = model.duplicates.map(entry => ({ id: entry.id, places: entry.places.map(place => ({ document: `${REQUIREMENT_SET_PATH}/${place.document}`, line: place.line })) }));
  return { present: true, duplicates, recordMarkers, sources, model };
}

const placeText = place => `${place.document}（${place.line} 行目）`;
export const duplicateIdMessage = duplicate => `番号 ${duplicate.id} が ${duplicate.places.length} か所で定義されています: ${duplicate.places.map(placeText).join(' と ')}。別々に足した要求を合わせた時に起きます。次の手: ${RENUMBER_COMMAND} で直し方を確かめ、--write を付けて直す（手で番号を書き換えない）。`;
export const RECORD_MARKER_MESSAGE = `${ID_RECORD_RELATIVE_PATH} に、合わせた時の印（<<<<<<<）が残っています。次の手: ${RENUMBER_COMMAND} --write（番号の記録を、両側の大きい方の番号で書き戻す）。`;

/**
 * harness check に足す指摘。読めない組は失敗にせず、警告の 1 行を返す（更新しただけの案件を、別の理由で落とさない）。
 * @returns {Promise<{ problems: string[], warning: string|null }>}
 */
export async function duplicateIdProblems(root) {
  let found;
  try { found = await readDuplicateIds(root); }
  catch (error) { return { problems: [], warning: `警告: 要件の番号の重なりを確かめられませんでした（${String(error?.message ?? error).split(/\r?\n/)[0].slice(0, 200)}）。node tools/harness.mjs requirements check --tier 2|3 で確かめてください。` }; }
  if (!found.present) return { problems: [], warning: null };
  return { problems: [...(found.recordMarkers ? [RECORD_MARKER_MESSAGE] : []), ...found.duplicates.map(duplicateIdMessage)], warning: null };
}

/**
 * 会話の開始時の 1 行。重なり（か、番号の記録の印）がある時だけ文を返す。無い・読めない時は null。
 * @returns {Promise<string|null>}
 */
export async function duplicateIdNotice(root) {
  let found;
  try { found = await readDuplicateIds(root); } catch { return null; }
  if (!found.present || (!found.duplicates.length && !found.recordMarkers)) return null;
  if (!found.duplicates.length) return `要件の番号の記録に、合わせた時の印が残っています。先に ${RENUMBER_COMMAND} --write で書き戻します。`;
  const [first, ...rest] = found.duplicates;
  return `要件の番号が重なっています（${first.id}${rest.length ? ` ほか ${rest.length} 件` : ''}）。先に ${RENUMBER_COMMAND} で直し方を確かめ、--write で直します（手で番号を書き換えない）。`;
}
