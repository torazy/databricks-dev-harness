// 作業記録の設計の文書の組（front matter の `designs:`）。
// - 新しい形（形 3 の新しい依頼の作業記録）は `designs: []`（JSON の配列。初めは空）を持ち、`architecture:` を持たない。
//   組の要素は ID ごとの設計の文書（docs/product/functions/FN-NN-<題>.md など）の、案件の根からの / 区切りの相対パス。
// - 旧い形は `architecture:` の 1 本（依頼ごとの設計書）。1 件の組として読む（unassigned・none は空）。
// task の `architecture:` は組の中の 1 件、範囲の承認の固定と drive の凍結は組の全部を対象にする。
import { readFile } from 'node:fs/promises';
import { findSession } from './session-state.mjs';
import { atomicWrite, parseFrontmatter, replaceFrontmatterField, withFileLock } from './shared.mjs';

export const DESIGNS_FIELD = 'designs';
const EMPTY_REFERENCES = new Set(['', 'unassigned', 'none']);
const DESIGN_SET_LIMIT = 200;

/** 組の欄の文字（JSON の配列）を読む。形が違えば投げる（黙って空にしない）。 */
export function parseDesignList(value) {
  let list;
  try { list = JSON.parse(String(value ?? '').trim()); } catch { list = null; }
  if (!Array.isArray(list) || list.length > DESIGN_SET_LIMIT || list.some(item => typeof item !== 'string' || !item.trim() || /[\r\n]/.test(item))) {
    throw new Error(`作業記録の設計の文書の組（${DESIGNS_FIELD}:）は、パスの JSON の配列（例: ${DESIGNS_FIELD}: ["docs/product/functions/FN-01-受注.md"]、空なら []）にしてください: ${value}`);
  }
  if (new Set(list).size !== list.length) throw new Error(`作業記録の設計の文書の組（${DESIGNS_FIELD}:）に同じパスが 2 回あります。`);
  return list;
}

/** 作業記録（front matter の欄）が新しい形（designs: の組を持つ）か。 */
export const hasDesignSet = session => Boolean(session) && Object.hasOwn(session, DESIGNS_FIELD);

/**
 * 作業記録の設計の文書の組。新しい形は designs: の組、旧い形は architecture: の 1 本を 1 件の組として返す。
 * @param {Record<string, string>} session  作業記録の front matter の欄
 * @returns {{ perId: boolean, paths: string[] }}
 */
export function sessionDesignSet(session) {
  if (hasDesignSet(session)) return { perId: true, paths: parseDesignList(session[DESIGNS_FIELD]) };
  const single = typeof session?.architecture === 'string' ? session.architecture.trim() : '';
  return { perId: false, paths: EMPTY_REFERENCES.has(single) ? [] : [single] };
}

/**
 * 作業記録の designs: の組に設計の文書を足す（design new --session）。新しい形の作業記録で、進行中の物だけ。既にあれば変えない。
 * @returns {Promise<{ session: string, designs: string[], added: boolean }>}
 */
export async function addSessionDesign(root, sessionId, designPath) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('--session には作業記録の ID を指定してください。');
  const found = await findSession(root, sessionId);
  if (found.id !== sessionId) throw new Error(`--session には作業記録の ID を正確に指定してください（見つかった物: ${found.id}）。`);
  return withFileLock(found.path, async () => {
    const text = await readFile(found.path, 'utf8');
    const fields = parseFrontmatter(text);
    if (fields.status !== 'active') throw new Error(`作業記録 ${sessionId} は進行中ではありません（status: ${fields.status}）。設計の文書の組には進行中の作業記録だけに足せます。`);
    if (!hasDesignSet(fields)) throw new Error(`作業記録 ${sessionId} は設計の文書の組（${DESIGNS_FIELD}:）を持たない旧い形です（設計の参照は architecture: の 1 本）。--session は形 3 の新しい依頼の作業記録だけに使えます。`);
    const designs = parseDesignList(fields[DESIGNS_FIELD]);
    if (designs.includes(designPath)) return { session: sessionId, designs, added: false };
    const next = [...designs, designPath];
    if (next.length > DESIGN_SET_LIMIT) throw new Error(`設計の文書の組は ${DESIGN_SET_LIMIT} 件までです。`);
    await atomicWrite(found.path, replaceFrontmatterField(text, DESIGNS_FIELD, JSON.stringify(next)));
    return { session: sessionId, designs: next, added: true };
  });
}
