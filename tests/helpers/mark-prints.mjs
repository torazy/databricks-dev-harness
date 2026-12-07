// 合成の回答の記録の、画面からの取り込みの節の表に、印の行の文の指紋の列を足す試験の補助。
// 取り込みの CLI は印を付けた行の文の指紋を節の表の列（MARK_PRINT_COLUMN）に書く（節の sha256 が守る）。合成の節にも同じ列を足す。
import { MARK_PRINT_COLUMN } from '../../tools/lib/requirements-checks.mjs';

/**
 * prints（書き出しの印 12 桁 → { ID: 指紋 }）にある節だけ、表の見出し・区切り・各行の後ろに指紋の列を足す（指紋の無い行は —）。
 * @param {string} text  回答の記録の文
 * @param {Record<string, Record<string, string>>} prints
 */
export function withMarkPrints(text, prints = {}) {
  let current = null;
  return String(text).split('\n').map(line => {
    const heading = /^## 画面からの取り込み（.*書き出し ([0-9a-f]{12})）\s*$/.exec(line);
    if (heading) { current = prints[heading[1]] ?? null; return line; }
    if (/^#{1,2} /.test(line)) { current = null; return line; }
    if (!current || !line.startsWith('|')) return line;
    if (/^\|\s*質問\s*\|/.test(line)) return `${line} ${MARK_PRINT_COLUMN} |`;
    if (/^\|(?:\s*:?-+:?\s*\|)+\s*$/.test(line)) return `${line}---|`;
    const id = line.split('|')[2]?.trim();
    return `${line} ${current[id] ?? '—'} |`;
  }).join('\n');
}
